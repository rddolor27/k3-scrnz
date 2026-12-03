use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize, Serializer};
use tauri::ipc::Request;
use tauri::{AppHandle, Manager, Window};
use tauri_plugin_dialog::{DialogExt, FilePath};
use thiserror::Error;
use tokio::io::AsyncWriteExt;
use tokio::sync::oneshot;

use crate::adb::{self, AdbError, AdbServer, DeviceSel, MODE_FILE_0644, ShellEvent, shell_quote};

const MAX_UPLOAD: u64 = 256 * 1024 * 1024;
const LIST_TIMEOUT: Duration = Duration::from_secs(30);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_FOLDER_FILES: usize = 5_000;
const MAX_FOLDER_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_SAVE_ITEMS: usize = 1_000;
const MAX_REMEMBERED: usize = 256;
const S_IFMT: u32 = 0o170_000;
const S_IFDIR: u32 = 0o040_000;
const S_IFREG: u32 = 0o100_000;
const S_IFLNK: u32 = 0o120_000;

const PROTECTED: &[&str] = &[
    "/sdcard/Android",
    "/storage/emulated",
    "/storage/emulated/0",
    "/storage/emulated/0/Android",
    "/storage/self",
    "/storage/self/primary",
    "/mnt/sdcard",
    "/data/local/tmp",
];

// Types the OS runs instead of showing (Outlook's blocked list and more): Open never launches them.
const RISKY_EXTENSIONS: &[&str] = &[
    "ade",
    "adp",
    "app",
    "appimage",
    "appinstaller",
    "application",
    "appref-ms",
    "appx",
    "appxbundle",
    "asp",
    "aspx",
    "asx",
    "bas",
    "bash",
    "bat",
    "bgi",
    "cab",
    "cer",
    "chm",
    "cmd",
    "cnt",
    "com",
    "command",
    "cpl",
    "crt",
    "csh",
    "der",
    "desktop",
    "diagcab",
    "diagcfg",
    "diagpkg",
    "dll",
    "exe",
    "fxp",
    "gadget",
    "grp",
    "hlp",
    "hpj",
    "hta",
    "htc",
    "img",
    "inf",
    "ins",
    "iso",
    "isp",
    "its",
    "jar",
    "jnlp",
    "js",
    "jse",
    "ksh",
    "library-ms",
    "lnk",
    "mad",
    "maf",
    "mag",
    "mam",
    "maq",
    "mar",
    "mas",
    "mat",
    "mau",
    "mav",
    "maw",
    "mcf",
    "mda",
    "mdb",
    "mde",
    "mdt",
    "mdw",
    "mdz",
    "mht",
    "mhtml",
    "msc",
    "msh",
    "msh1",
    "msh1xml",
    "msh2",
    "msh2xml",
    "mshxml",
    "msi",
    "msix",
    "msixbundle",
    "msp",
    "mst",
    "msu",
    "ocx",
    "ops",
    "osd",
    "pcd",
    "pif",
    "pl",
    "plg",
    "prf",
    "prg",
    "printerexport",
    "ps1",
    "ps1xml",
    "ps2",
    "ps2xml",
    "psc1",
    "psc2",
    "psd1",
    "psdm1",
    "psm1",
    "pssc",
    "pst",
    "py",
    "pyc",
    "pyo",
    "pyw",
    "pyz",
    "pyzw",
    "rdp",
    "reg",
    "run",
    "scf",
    "scr",
    "sct",
    "search-ms",
    "searchconnector-ms",
    "settingcontent-ms",
    "sh",
    "shb",
    "shs",
    "sys",
    "theme",
    "themepack",
    "tmp",
    "url",
    "vb",
    "vbe",
    "vbp",
    "vbs",
    "vhd",
    "vhdx",
    "vsmacros",
    "vsw",
    "webpnp",
    "website",
    "workflow",
    "ws",
    "wsb",
    "wsc",
    "wsf",
    "wsh",
    "xbap",
    "xll",
    "xnk",
];

static LAST_SAVE_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
static SAVED_PATHS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

#[derive(Debug, Error)]
pub enum FilesError {
    #[error("invalid device path: {0}")]
    InvalidPath(String),
    #[error("invalid package name: {0}")]
    InvalidPackage(String),
    #[error("{0}")]
    Refused(String),
    #[error("{0}")]
    Device(String),
    #[error("the device did not respond in time")]
    Timeout,
    #[error(transparent)]
    Adb(#[from] AdbError),
    #[error("local file: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    App(String),
}

impl Serialize for FilesError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    Dir,
    File,
    Link,
    Other,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub kind: FileKind,
    pub size: u64,
    pub modified: i64,
    pub mode: String,
    pub link_target: Option<String>,
    pub link_kind: Option<FileKind>,
}

impl FileEntry {
    // A link whose target can't be read sorts with the folders, where the UI lets it open.
    fn is_folder(&self) -> bool {
        match self.kind {
            FileKind::Dir => true,
            FileKind::Link => !matches!(self.link_kind, Some(FileKind::File | FileKind::Other)),
            _ => false,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub path: String,
    pub entries: Vec<FileEntry>,
    pub error: Option<String>,
}

async fn within<T>(
    limit: Duration,
    work: impl Future<Output = Result<T, FilesError>>,
) -> Result<T, FilesError> {
    tokio::time::timeout(limit, work)
        .await
        .map_err(|_| FilesError::Timeout)?
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

struct Target {
    sel: DeviceSel,
    run_as: Option<String>,
}

impl Target {
    fn new(serial: String, run_as: Option<String>) -> Result<Self, FilesError> {
        let run_as = run_as
            .filter(|p| !p.is_empty())
            .map(validate_package)
            .transpose()?;
        Ok(Self {
            sel: DeviceSel::Serial(serial),
            run_as,
        })
    }

    fn command(&self, cmd: &str) -> String {
        match &self.run_as {
            Some(package) => format!("run-as {package} {cmd}"),
            None => cmd.to_owned(),
        }
    }

    // run-as starts one program, so a script with `;` needs its own shell.
    fn script(&self, script: &str) -> String {
        match &self.run_as {
            Some(package) => format!("run-as {package} sh -c {}", shell_quote(script)),
            None => script.to_owned(),
        }
    }

    async fn run(&self, cmd: &str) -> Result<adb::ShellOutput, FilesError> {
        Ok(adb::shell(&AdbServer::default(), &self.sel, &self.command(cmd)).await?)
    }

    async fn run_script(&self, script: &str) -> Result<adb::ShellOutput, FilesError> {
        Ok(adb::shell(&AdbServer::default(), &self.sel, &self.script(script)).await?)
    }

    async fn run_ok(&self, cmd: &str) -> Result<adb::ShellOutput, FilesError> {
        let out = within(COMMAND_TIMEOUT, self.run(cmd)).await?;
        match out.exit_code {
            Some(0) => Ok(out),
            Some(_) => Err(FilesError::Device(output_text(&out.stderr, &out.stdout))),
            None => Err(FilesError::Device("the device disconnected".into())),
        }
    }
}

pub(crate) fn output_text(stderr: &[u8], stdout: &[u8]) -> String {
    let text = if stderr.is_empty() { stdout } else { stderr };
    let text = String::from_utf8_lossy(text).trim().to_owned();
    if text.is_empty() {
        "the device command failed".into()
    } else {
        text
    }
}

pub(crate) fn validate_package(package: String) -> Result<String, FilesError> {
    let valid = package.len() <= 255
        && package.contains('.')
        && !package.starts_with('.')
        && !package.ends_with('.')
        && package
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.');
    if valid {
        Ok(package)
    } else {
        Err(FilesError::InvalidPackage(package))
    }
}

fn normalize_path(path: &str) -> Result<String, FilesError> {
    if !path.starts_with('/') || path.contains(['\0', '\n', '\r']) {
        return Err(FilesError::InvalidPath(path.to_owned()));
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err(FilesError::InvalidPath(path.to_owned())),
            part => parts.push(part),
        }
    }
    Ok(format!("/{}", parts.join("/")))
}

fn join(dir: &str, name: &str) -> Result<String, FilesError> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\0', '\n', '\r']) {
        return Err(FilesError::InvalidPath(name.to_owned()));
    }
    let dir = normalize_path(dir)?;
    Ok(if dir == "/" {
        format!("/{name}")
    } else {
        format!("{dir}/{name}")
    })
}

fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn kind_of(mode: u32) -> FileKind {
    match mode & S_IFMT {
        S_IFDIR => FileKind::Dir,
        S_IFREG => FileKind::File,
        S_IFLNK => FileKind::Link,
        _ => FileKind::Other,
    }
}

// A random per-request marker starts each record, so a name with a newline can't forge entries.
struct Markers(String);

impl Markers {
    fn new() -> Self {
        Self(format!("@tri:{:016x}:", rand::random::<u64>()))
    }

    fn tag(&self, kind: char) -> String {
        format!("{}{kind}@", self.0)
    }
}

fn parse_entry(record: &str) -> Option<FileEntry> {
    let mut fields = record.splitn(4, ' ');
    let mode = u32::from_str_radix(fields.next()?, 16).ok()?;
    let size = fields.next()?.parse().ok()?;
    let modified = fields.next()?.parse().ok()?;
    let name = base_name(fields.next()?);
    if name.is_empty() {
        return None;
    }
    Some(FileEntry {
        name: name.to_owned(),
        kind: kind_of(mode),
        size,
        modified,
        mode: mode_string(mode),
        link_target: None,
        link_kind: None,
    })
}

const QUOTES: [(&str, &str); 3] = [("'", "'"), ("`", "'"), ("\"", "\"")];

fn unquote(text: &str) -> &str {
    QUOTES
        .iter()
        .find_map(|(open, close)| text.strip_prefix(open)?.strip_suffix(close))
        .unwrap_or(text)
}

// toybox prints `path -> 'target'` for `%N`, with no escaping; other builds quote the path too.
fn link_target(path: &str, long: &str) -> Option<String> {
    for (open, close) in [("", "")].iter().chain(QUOTES.iter()) {
        let Some(rest) = long
            .strip_prefix(open)
            .and_then(|rest| rest.strip_prefix(path))
            .and_then(|rest| rest.strip_prefix(close))
            .and_then(|rest| rest.strip_prefix(" -> "))
        else {
            continue;
        };
        let target = unquote(rest);
        if !target.is_empty() {
            return Some(target.to_owned());
        }
    }
    None
}

fn parse_listing(stdout: &str, markers: &Markers) -> Vec<FileEntry> {
    let mut entries = Vec::new();
    let mut targets = HashMap::new();
    let mut kinds = HashMap::new();
    let mut link = None;
    for record in stdout.split(markers.0.as_str()).skip(1) {
        let Some((tag, body)) = record.split_once('@') else {
            continue;
        };
        let body = body.strip_suffix('\n').unwrap_or(body);
        match tag {
            "e" => entries.extend(parse_entry(body)),
            "l" => link = Some(body),
            "t" => {
                if let Some(path) = link.take()
                    && let Some(target) = link_target(path, body)
                {
                    targets.insert(base_name(path).to_owned(), target);
                }
            }
            "k" => {
                if let Some((mode, path)) = body.split_once(' ')
                    && let Ok(mode) = u32::from_str_radix(mode, 16)
                {
                    kinds.insert(base_name(path).to_owned(), kind_of(mode));
                }
            }
            _ => {}
        }
    }
    for entry in &mut entries {
        if entry.kind == FileKind::Link {
            entry.link_target = targets.remove(&entry.name);
            entry.link_kind = kinds.remove(&entry.name);
        }
    }
    entries.sort_by_cached_key(|e| (!e.is_folder(), e.name.to_lowercase()));
    entries
}

fn mode_string(mode: u32) -> String {
    let kind = match mode & S_IFMT {
        S_IFDIR => 'd',
        S_IFLNK => 'l',
        S_IFREG => '-',
        0o020_000 => 'c',
        0o060_000 => 'b',
        0o010_000 => 'p',
        0o140_000 => 's',
        _ => '?',
    };
    let mut text = String::with_capacity(10);
    text.push(kind);
    for shift in [6, 3, 0] {
        let bits = (mode >> shift) & 0o7;
        text.push(if bits & 0o4 != 0 { 'r' } else { '-' });
        text.push(if bits & 0o2 != 0 { 'w' } else { '-' });
        text.push(if bits & 0o1 != 0 { 'x' } else { '-' });
    }
    text
}

/// `invoice<U+202E>fdp.exe` shows as a PDF in Explorer.
fn is_format_char(c: char) -> bool {
    matches!(c,
        '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{FEFF}'
        | '\u{200B}'..='\u{200F}'
        | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{2064}'
        | '\u{2066}'..='\u{2069}')
}

pub(crate) fn local_name(name: &str) -> String {
    let mut clean: String = name
        .chars()
        .map(|c| {
            if c.is_control()
                || is_format_char(c)
                || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    while clean.ends_with(['.', ' ']) {
        clean.pop();
    }
    let stem = clean
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches([' ', '.'])
        .to_ascii_uppercase();
    let reserved = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ((stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem.chars().count() == 4
        && stem.ends_with(|c: char| c.is_ascii_digit() || matches!(c, '¹' | '²' | '³')));
    if clean.is_empty() || reserved {
        clean.insert(0, '_');
    }
    clean
}

pub(crate) fn downloads_root(app: &AppHandle) -> Result<PathBuf, FilesError> {
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| FilesError::App(format!("no Downloads folder: {e}")))?;
    Ok(dir.join("ad3-scrnz"))
}

fn cache_root(app: &AppHandle) -> Result<PathBuf, FilesError> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| FilesError::App(format!("no cache folder: {e}")))?;
    Ok(dir.join("device-explorer"))
}

pub(crate) async fn reserve_unique(dir: &Path, name: &str) -> Result<PathBuf, FilesError> {
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem, format!(".{ext}")),
        _ => (name, String::new()),
    };
    for n in 0..1000 {
        let candidate = if n == 0 {
            dir.join(name)
        } else {
            dir.join(format!("{stem} ({n}){ext}"))
        };
        match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
            .await
        {
            Ok(_) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
    }
    Err(FilesError::Refused(format!(
        "too many copies of {name} in {}",
        dir.display()
    )))
}

fn part_path(local: &Path) -> PathBuf {
    let mut part = local.as_os_str().to_owned();
    part.push(format!(".{:08x}.part", rand::random::<u32>()));
    PathBuf::from(part)
}

#[tauri::command]
pub async fn list_dir(
    serial: String,
    path: String,
    run_as: Option<String>,
) -> Result<Listing, FilesError> {
    let target = Target::new(serial, run_as)?;
    let path = normalize_path(&path)?;
    // The trailing slash makes find follow a symlinked directory such as /sdcard.
    let dir = shell_quote(&if path == "/" {
        "/".to_owned()
    } else {
        format!("{path}/")
    });
    let markers = Markers::new();
    let children = format!("find {dir} -mindepth 1 -maxdepth 1");
    let script = format!(
        "{children} -exec stat -c {} {{}} +; s=$?; \
         {children} -type l -exec stat -c {} {{}} + 2>/dev/null; \
         {children} -type l -exec stat -L -c {} {{}} + 2>/dev/null; \
         exit $s",
        shell_quote(&format!("{}%f %s %Y %n", markers.tag('e'))),
        shell_quote(&format!("{}%n{}%N", markers.tag('l'), markers.tag('t'))),
        shell_quote(&format!("{}%f %n", markers.tag('k'))),
    );
    let out = within(LIST_TIMEOUT, target.run_script(&script)).await?;
    let entries = parse_listing(&String::from_utf8_lossy(&out.stdout), &markers);
    let error = match out.exit_code {
        Some(0) => None,
        Some(_) => Some(
            output_text(&out.stderr, b"")
                .lines()
                .next()
                .unwrap_or("listing failed")
                .to_owned(),
        ),
        None => Some("the device disconnected".into()),
    };
    Ok(Listing {
        path,
        entries,
        error,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceItem {
    pub path: String,
    pub run_as: Option<String>,
    pub dir: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub path: String,
    pub files: usize,
    pub failed: Vec<String>,
}

struct SaveItem {
    target: Target,
    path: String,
    name: String,
    tree: Option<Vec<RemoteItem>>,
}

struct RemoteItem {
    dir: bool,
    size: u64,
    relative: String,
}

struct FolderCopy {
    root: PathBuf,
    files: usize,
    failed: Vec<String>,
}

fn last_save_dir(app: &AppHandle) -> Option<PathBuf> {
    locked(&LAST_SAVE_DIR)
        .clone()
        .or_else(|| app.path().download_dir().ok())
}

fn remember_save_dir(dir: &Path) {
    *locked(&LAST_SAVE_DIR) = Some(dir.to_path_buf());
}

async fn remember_saved(path: &Path) {
    let Ok(path) = tokio::fs::canonicalize(path).await else {
        return;
    };
    let mut saved = locked(&SAVED_PATHS);
    saved.retain(|known| known != &path);
    if saved.len() >= MAX_REMEMBERED {
        saved.remove(0);
    }
    saved.push(path);
}

fn was_saved(resolved: &Path) -> bool {
    locked(&SAVED_PATHS).iter().any(|known| known == resolved)
}

async fn picked(rx: oneshot::Receiver<Option<FilePath>>) -> Result<Option<PathBuf>, FilesError> {
    let picked = rx
        .await
        .map_err(|_| FilesError::App("the file dialog could not be shown".into()))?;
    picked
        .map(|path| {
            path.into_path()
                .map_err(|e| FilesError::App(format!("unusable location: {e}")))
        })
        .transpose()
}

async fn ask_save_path(
    app: &AppHandle,
    window: &Window,
    name: &str,
) -> Result<Option<PathBuf>, FilesError> {
    let (tx, rx) = oneshot::channel();
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Save As")
        .set_file_name(name)
        .set_parent(window);
    if let Some(dir) = last_save_dir(app) {
        dialog = dialog.set_directory(dir);
    }
    dialog.save_file(move |path| {
        let _ = tx.send(path);
    });
    picked(rx).await
}

async fn ask_folder(
    app: &AppHandle,
    window: &Window,
    title: &str,
) -> Result<Option<PathBuf>, FilesError> {
    let (tx, rx) = oneshot::channel();
    let mut dialog = app.dialog().file().set_title(title).set_parent(window);
    if let Some(dir) = last_save_dir(app) {
        dialog = dialog.set_directory(dir);
    }
    dialog.pick_folder(move |path| {
        let _ = tx.send(path);
    });
    picked(rx).await
}

#[tauri::command]
pub async fn save_as(
    app: AppHandle,
    window: Window,
    serial: String,
    items: Vec<DeviceItem>,
) -> Result<Option<Saved>, FilesError> {
    if items.is_empty() || items.len() > MAX_SAVE_ITEMS {
        return Err(FilesError::Refused(format!(
            "select 1 to {MAX_SAVE_ITEMS} files or folders to save"
        )));
    }
    // Folders are listed before any dialog, so a refusal comes before the user picks a place.
    let mut plan = Vec::with_capacity(items.len());
    for item in items {
        let target = Target::new(serial.clone(), item.run_as)?;
        let path = normalize_path(&item.path)?;
        let Some(name) = path
            .rsplit('/')
            .next()
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
        else {
            return Err(FilesError::Refused(
                "pick files or folders inside /, not / itself".into(),
            ));
        };
        let tree = if item.dir {
            Some(
                scan_folder(&target, &path)
                    .await
                    .map_err(|e| FilesError::Device(format!("{path}: {e}")))?,
            )
        } else {
            None
        };
        plan.push(SaveItem {
            target,
            path,
            name,
            tree,
        });
    }
    let (files, bytes) = plan
        .iter()
        .filter_map(|item| item.tree.as_ref())
        .flatten()
        .filter(|item| !item.dir)
        .fold((0usize, 0u64), |(files, bytes), item| {
            (files + 1, bytes + item.size)
        });
    if files > MAX_FOLDER_FILES || bytes > MAX_FOLDER_BYTES {
        return Err(FilesError::Refused(format!(
            "the folders hold {files} files ({} MB); saving stops at {MAX_FOLDER_FILES} files or 4 GB",
            bytes / 1_000_000
        )));
    }

    if let [item] = plan.as_slice()
        && item.tree.is_none()
    {
        let Some(local) = ask_save_path(&app, &window, &local_name(&item.name)).await? else {
            return Ok(None);
        };
        if let Err(e) = pull_to(&item.target, &item.path, &local).await {
            tracing::warn!(%serial, path = %item.path, "save failed: {e}");
            return Err(e);
        }
        if let Some(dir) = local.parent() {
            remember_save_dir(dir);
        }
        remember_saved(&local).await;
        tracing::info!(%serial, path = %item.path, local = %local.display(), "saved");
        return Ok(Some(Saved {
            path: local.display().to_string(),
            files: 1,
            failed: Vec::new(),
        }));
    }

    let title = match plan.as_slice() {
        [item] => format!("Save the {} folder into…", item.name),
        _ => format!("Save {} items into…", plan.len()),
    };
    let Some(dir) = ask_folder(&app, &window, &title).await? else {
        return Ok(None);
    };
    remember_save_dir(&dir);
    let mut saved = 0;
    let mut failed = Vec::new();
    let mut shown = dir.clone();
    for item in &plan {
        match &item.tree {
            Some(tree) => {
                match copy_folder(&item.target, &item.path, &item.name, tree, &dir, &serial).await {
                    Ok(copy) => {
                        saved += copy.files;
                        failed.extend(copy.failed);
                        if plan.len() == 1 {
                            shown = copy.root;
                        }
                    }
                    Err(e) if plan.len() == 1 => return Err(e),
                    Err(e) => failed.push(format!("{}: {e}", item.path)),
                }
            }
            None => match save_into(&item.target, &item.path, &item.name, &dir).await {
                Ok(_) => saved += 1,
                Err(e) => {
                    tracing::warn!(%serial, path = %item.path, "save skipped a file: {e}");
                    failed.push(format!("{}: {e}", item.path));
                }
            },
        }
    }
    remember_saved(&shown).await;
    tracing::info!(%serial, local = %dir.display(), files = saved, failed = failed.len(), "saved into a folder");
    Ok(Some(Saved {
        path: shown.display().to_string(),
        files: saved,
        failed,
    }))
}

async fn save_into(
    target: &Target,
    path: &str,
    name: &str,
    dir: &Path,
) -> Result<PathBuf, FilesError> {
    let local = reserve_unique(dir, &local_name(name)).await?;
    if let Err(e) = pull_to(target, path, &local).await {
        let _ = tokio::fs::remove_file(&local).await;
        return Err(e);
    }
    Ok(local)
}

fn parse_tree(stdout: &str, marker: &str, base: &str) -> Vec<RemoteItem> {
    stdout
        .split(marker)
        .filter_map(|record| {
            let record = record.strip_suffix('\n').unwrap_or(record);
            let (mode, rest) = record.split_once(' ')?;
            let (size, full) = rest.split_once(' ')?;
            let relative = full.strip_prefix(base)?;
            if relative.is_empty() || relative.contains(['\n', '\r']) {
                return None;
            }
            let mode = u32::from_str_radix(mode, 16).ok()?;
            Some(RemoteItem {
                dir: mode & S_IFMT == S_IFDIR,
                size: size.parse().ok()?,
                relative: relative.to_owned(),
            })
        })
        .collect()
}

async fn scan_folder(target: &Target, path: &str) -> Result<Vec<RemoteItem>, FilesError> {
    let base = format!("{path}/");
    let marker = Markers::new().tag('e');
    let cmd = format!(
        "find {} -mindepth 1 \\( -type d -o -type f \\) -exec stat -c {} {{}} +",
        shell_quote(&base),
        shell_quote(&format!("{marker}%f %s %n"))
    );
    let out = within(COMMAND_TIMEOUT, target.run(&cmd)).await?;
    let items = parse_tree(&String::from_utf8_lossy(&out.stdout), &marker, &base);
    if items.is_empty() && out.exit_code != Some(0) {
        return Err(FilesError::Device(output_text(&out.stderr, b"")));
    }
    Ok(items)
}

async fn create_unique_dir(parent: &Path, name: &str) -> Result<PathBuf, FilesError> {
    for n in 0..1000 {
        let candidate = if n == 0 {
            parent.join(name)
        } else {
            parent.join(format!("{name} ({n})"))
        };
        match tokio::fs::create_dir(&candidate).await {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
    }
    Err(FilesError::Refused(format!(
        "too many copies of {name} in {}",
        parent.display()
    )))
}

async fn copy_folder(
    target: &Target,
    path: &str,
    name: &str,
    tree: &[RemoteItem],
    parent: &Path,
    serial: &str,
) -> Result<FolderCopy, FilesError> {
    let base = format!("{path}/");
    let root = create_unique_dir(parent, &local_name(name)).await?;
    let mut files = 0;
    let mut failed = Vec::new();
    for item in tree {
        let local = item
            .relative
            .split('/')
            .fold(root.clone(), |dir, part| dir.join(local_name(part)));
        if item.dir {
            tokio::fs::create_dir_all(&local).await?;
            continue;
        }
        if let Some(dir) = local.parent() {
            tokio::fs::create_dir_all(dir).await?;
        }
        match pull_to(target, &format!("{base}{}", item.relative), &local).await {
            Ok(()) => files += 1,
            Err(e) => {
                tracing::warn!(%serial, file = %item.relative, "folder save skipped a file: {e}");
                failed.push(item.relative.clone());
            }
        }
    }
    Ok(FolderCopy {
        root,
        files,
        failed,
    })
}

async fn pull_to(target: &Target, path: &str, local: &Path) -> Result<(), FilesError> {
    let part = part_path(local);
    let result = match download_into(target, path, &part).await {
        Ok(()) => tokio::fs::rename(&part, local)
            .await
            .map_err(FilesError::from),
        Err(e) => Err(e),
    };
    if result.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    result
}

async fn download_into(target: &Target, path: &str, part: &Path) -> Result<(), FilesError> {
    let mut file = tokio::fs::File::create(part).await?;
    let result = match &target.run_as {
        None => adb::pull(&AdbServer::default(), &target.sel, path, &mut file)
            .await
            .map(|_| ())
            .map_err(FilesError::from),
        Some(_) => pull_with_run_as(target, path, &mut file).await,
    };
    let flushed = file.flush().await;
    result?;
    flushed?;
    Ok(())
}

async fn pull_with_run_as(
    target: &Target,
    path: &str,
    file: &mut tokio::fs::File,
) -> Result<(), FilesError> {
    let cmd = target.command(&format!("cat {}", shell_quote(path)));
    let mut process = adb::shell_spawn(&AdbServer::default(), &target.sel, &cmd).await?;
    let mut stderr = Vec::new();
    loop {
        let event = tokio::time::timeout(IDLE_TIMEOUT, process.next_event())
            .await
            .map_err(|_| FilesError::Timeout)??;
        match event {
            Some(ShellEvent::Stdout(data)) => file.write_all(&data).await?,
            Some(ShellEvent::Stderr(data)) => stderr.extend_from_slice(&data),
            Some(ShellEvent::Exit(0)) => return Ok(()),
            Some(ShellEvent::Exit(_)) => return Err(FilesError::Device(output_text(&stderr, b""))),
            None => return Err(FilesError::Device("the device disconnected".into())),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub path: String,
    pub launched: bool,
}

fn is_risky(file: &Path) -> bool {
    file.extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .is_some_and(|ext| ext.starts_with('{') || RISKY_EXTENSIONS.contains(&ext.as_str()))
}

#[tauri::command]
pub async fn open_file(
    app: AppHandle,
    serial: String,
    path: String,
    run_as: Option<String>,
) -> Result<Opened, FilesError> {
    let target = Target::new(serial.clone(), run_as)?;
    let path = normalize_path(&path)?;
    if path == "/" {
        return Err(FilesError::InvalidPath(path));
    }
    let local = path
        .split('/')
        .filter(|part| !part.is_empty())
        .fold(cache_root(&app)?.join(local_name(&serial)), |dir, part| {
            dir.join(local_name(part))
        });
    if let Some(dir) = local.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    if let Err(e) = pull_to(&target, &path, &local).await {
        tracing::warn!(%serial, %path, "open failed: {e}");
        return Err(e);
    }
    let launched = !is_risky(&local);
    if launched {
        open_default(&local)?;
    }
    tracing::info!(%serial, %path, local = %local.display(), launched, "opened");
    Ok(Opened {
        path: local.display().to_string(),
        launched,
    })
}

async fn upload(
    target: &Target,
    dir: &str,
    name: &str,
    bytes: &[u8],
) -> Result<String, FilesError> {
    let remote = join(dir, name)?;
    let server = AdbServer::default();
    match &target.run_as {
        None => adb::push(&server, &target.sel, bytes, &remote, MODE_FILE_0644).await?,
        Some(_) => {
            // `cp file <existing dir>` would copy under the staging name.
            if within(
                COMMAND_TIMEOUT,
                target.run(&format!("test -d {}", shell_quote(&remote))),
            )
            .await?
            .exit_code
                == Some(0)
            {
                return Err(FilesError::Refused(format!(
                    "{remote} is a folder; rename the file or delete the folder first"
                )));
            }
            let staging = format!(
                "/data/local/tmp/ad3-scrnz-upload-{:016x}",
                rand::random::<u64>()
            );
            let copied =
                match adb::push(&server, &target.sel, bytes, &staging, MODE_FILE_0644).await {
                    Ok(()) => {
                        target
                            .run_ok(&format!(
                                "cp {} {}",
                                shell_quote(&staging),
                                shell_quote(&remote)
                            ))
                            .await
                    }
                    Err(e) => Err(e.into()),
                };
            // Cleanup as the shell user, who owns the staging file.
            let cleanup = adb::shell(
                &server,
                &target.sel,
                &format!("rm -f {}", shell_quote(&staging)),
            )
            .await;
            if !matches!(cleanup, Ok(ref out) if out.exit_code == Some(0)) {
                tracing::warn!(%staging, "could not remove the upload staging file");
            }
            copied?;
        }
    }
    tracing::info!(%remote, bytes = bytes.len(), run_as = ?target.run_as, "uploaded");
    Ok(remote)
}

fn check_upload_size(len: u64, name: &str) -> Result<(), FilesError> {
    if len > MAX_UPLOAD {
        return Err(FilesError::Refused(format!(
            "{name} is larger than {} MiB; push it with adb instead",
            MAX_UPLOAD / (1024 * 1024)
        )));
    }
    Ok(())
}

#[tauri::command]
pub async fn upload_path(
    serial: String,
    local_path: String,
    remote_dir: String,
    run_as: Option<String>,
) -> Result<String, FilesError> {
    let target = Target::new(serial, run_as)?;
    let local = PathBuf::from(&local_path);
    let meta = tokio::fs::metadata(&local).await?;
    if !meta.is_file() {
        return Err(FilesError::Refused(format!(
            "{local_path} is a folder; only files can be uploaded"
        )));
    }
    check_upload_size(meta.len(), &local_path)?;
    let name = local
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| FilesError::InvalidPath(local_path.clone()))?
        .to_owned();
    let bytes = tokio::fs::read(&local).await?;
    upload(&target, &remote_dir, &name, &bytes).await
}

pub(crate) fn json_header<T: DeserializeOwned>(request: &Request<'_>, name: &str) -> Option<T> {
    let value = request.headers().get(name)?.to_str().ok()?;
    serde_json::from_slice(&hex_decode(value)?).ok()
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

#[tauri::command]
pub async fn make_dir(
    serial: String,
    path: String,
    run_as: Option<String>,
) -> Result<(), FilesError> {
    let target = Target::new(serial, run_as)?;
    let path = normalize_path(&path)?;
    target
        .run_ok(&format!("mkdir {}", shell_quote(&path)))
        .await?;
    tracing::info!(%path, run_as = ?target.run_as, "folder created");
    Ok(())
}

#[tauri::command]
pub async fn make_file(
    serial: String,
    path: String,
    run_as: Option<String>,
) -> Result<(), FilesError> {
    let target = Target::new(serial, run_as)?;
    let path = normalize_path(&path)?;
    let quoted = shell_quote(&path);
    // touch would only bump the date of an existing file, or create a dangling link's target.
    let check = within(
        COMMAND_TIMEOUT,
        target.run_script(&format!("test -e {quoted} || test -L {quoted}")),
    )
    .await?;
    if check.exit_code == Some(0) {
        return Err(FilesError::Refused(format!("{path} already exists")));
    }
    target.run_ok(&format!("touch {quoted}")).await?;
    tracing::info!(%path, run_as = ?target.run_as, "file created");
    Ok(())
}

fn is_app_data_root(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').skip(1).collect();
    match parts.as_slice() {
        ["data", "data", _] => true,
        ["data", "user", user, _] => user.chars().all(|c| c.is_ascii_digit()),
        _ => false,
    }
}

#[tauri::command]
pub async fn delete_path(
    serial: String,
    path: String,
    run_as: Option<String>,
) -> Result<(), FilesError> {
    let target = Target::new(serial, run_as)?;
    let path = normalize_path(&path)?;
    if path.matches('/').count() < 2
        || PROTECTED.contains(&path.as_str())
        || is_app_data_root(&path)
    {
        return Err(FilesError::Refused(format!(
            "{path} is protected: top-level, storage and app-data folders are never deleted"
        )));
    }
    target
        .run_ok(&format!("rm -r {}", shell_quote(&path)))
        .await?;
    tracing::info!(%path, run_as = ?target.run_as, "deleted");
    Ok(())
}

#[tauri::command]
pub fn reveal_file(app: AppHandle, path: String) -> Result<(), FilesError> {
    let refused =
        || FilesError::Refused("only files ad3.scrnz saved or opened can be shown".into());
    if path
        .chars()
        .any(|c| c.is_control() || matches!(c, '"' | '<' | '>' | '|' | '?' | '*'))
    {
        return Err(refused());
    }
    let local = PathBuf::from(&path);
    if local
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(refused());
    }
    let resolved = std::fs::canonicalize(&local).map_err(|_| refused())?;
    let in_root = [downloads_root(&app), cache_root(&app)]
        .into_iter()
        .filter_map(Result::ok)
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .any(|root| resolved.starts_with(root));
    if !(in_root || was_saved(&resolved)) || !(resolved.is_file() || resolved.is_dir()) {
        return Err(refused());
    }
    // Not `resolved`: on Windows it is a `\\?\` path, which Explorer rejects.
    reveal(&local)?;
    Ok(())
}

#[cfg(windows)]
fn explorer() -> PathBuf {
    std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join("explorer.exe"))
        .unwrap_or_else(|| PathBuf::from("explorer.exe"))
}

#[cfg(windows)]
fn reveal(file: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    // Explorer parses its own command line: `/select,"path"` must be one raw arg.
    std::process::Command::new(explorer())
        .raw_arg(format!("/select,\"{}\"", file.display()))
        .spawn()
        .map(drop)
}

#[cfg(windows)]
fn open_default(file: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    // Quoted as one raw arg so Explorer's parser keeps commas in the name.
    std::process::Command::new(explorer())
        .raw_arg(format!("\"{}\"", file.display()))
        .spawn()
        .map(drop)
}

#[cfg(target_os = "macos")]
fn reveal(file: &Path) -> std::io::Result<()> {
    std::process::Command::new("open")
        .arg("-R")
        .arg(file)
        .spawn()
        .map(drop)
}

#[cfg(target_os = "macos")]
fn open_default(file: &Path) -> std::io::Result<()> {
    std::process::Command::new("open")
        .arg(file)
        .spawn()
        .map(drop)
}

/// Linux file managers have no common "select this file", so open its folder.
#[cfg(not(any(windows, target_os = "macos")))]
fn reveal(file: &Path) -> std::io::Result<()> {
    let folder = file.parent().unwrap_or(file);
    std::process::Command::new("xdg-open")
        .arg(folder)
        .spawn()
        .map(drop)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn open_default(file: &Path) -> std::io::Result<()> {
    std::process::Command::new("xdg-open")
        .arg(file)
        .spawn()
        .map(drop)
}

#[tauri::command]
pub async fn list_packages(serial: String) -> Result<Vec<String>, FilesError> {
    let target = Target::new(serial, None)?;
    let out = target.run_ok("pm list packages -3").await?;
    let mut packages: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| line.trim().strip_prefix("package:"))
        .map(str::to_owned)
        .collect();
    packages.sort();
    Ok(packages)
}
