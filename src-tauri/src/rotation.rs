use std::time::Duration;

use serde::{Deserialize, Serialize, Serializer};
use thiserror::Error;

use crate::adb::{self, AdbError, AdbServer, DeviceSel, ShellOutput};
use crate::files;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
// Android 10 added `wm fixed-to-user-rotation`: without it, apps that ask for an orientation still rotate the display.
const FIXED_ROTATION_SDK: u32 = 29;

#[derive(Debug, Error)]
pub enum RotationError {
    #[error("{0}")]
    Device(String),
    #[error("unexpected display info from the device: {0}")]
    Probe(String),
    #[error("the device did not respond in time")]
    Timeout,
    #[error(transparent)]
    Adb(#[from] AdbError),
}

impl Serialize for RotationError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RotationLock {
    Auto,
    Portrait,
    Landscape,
}

struct DisplayFacts {
    sdk: u32,
    natural_landscape: bool,
}

async fn run(sel: &DeviceSel, cmd: &str) -> Result<ShellOutput, RotationError> {
    let out = tokio::time::timeout(COMMAND_TIMEOUT, adb::shell(&AdbServer::default(), sel, cmd))
        .await
        .map_err(|_| RotationError::Timeout)??;
    match out.exit_code {
        Some(0) => Ok(out),
        Some(_) => Err(RotationError::Device(files::output_text(
            &out.stderr,
            &out.stdout,
        ))),
        None => Err(RotationError::Device("the device disconnected".into())),
    }
}

fn parse_size(text: &str) -> Option<(u32, u32)> {
    let (width, height) = text.trim().split_once('x')?;
    Some((width.parse().ok()?, height.parse().ok()?))
}

fn parse_display(text: &str) -> Option<DisplayFacts> {
    let mut sdk = None;
    let mut physical = None;
    let mut forced = None;
    for line in text.lines().map(str::trim) {
        if let Some(value) = line.strip_prefix("sdk=") {
            sdk = value.parse().ok();
        } else if let Some(size) = line.strip_prefix("Physical size:") {
            physical = parse_size(size);
        } else if let Some(size) = line.strip_prefix("Override size:") {
            forced = parse_size(size);
        }
    }
    let (width, height) = forced.or(physical)?;
    Some(DisplayFacts {
        sdk: sdk?,
        natural_landscape: width > height,
    })
}

// Android's defaults: a landscape panel shows portrait at 270°, a portrait panel shows landscape at 90°.
fn user_rotation(lock: RotationLock, natural_landscape: bool) -> Option<u8> {
    match (lock, natural_landscape) {
        (RotationLock::Auto, _) => None,
        (RotationLock::Portrait, false) | (RotationLock::Landscape, true) => Some(0),
        (RotationLock::Portrait, true) => Some(3),
        (RotationLock::Landscape, false) => Some(1),
    }
}

fn lock_command(lock: RotationLock, display: &DisplayFacts) -> String {
    let fixed = display.sdk >= FIXED_ROTATION_SDK;
    match user_rotation(lock, display.natural_landscape) {
        Some(rotation) => {
            let mut cmd = format!(
                "settings put system accelerometer_rotation 0 && settings put system user_rotation {rotation}"
            );
            if fixed {
                cmd.push_str(" && wm fixed-to-user-rotation enabled");
            }
            cmd
        }
        None => {
            let release = if fixed {
                "(wm fixed-to-user-rotation default || wm fixed-to-user-rotation disabled) && "
            } else {
                ""
            };
            // The iMin ROM rotates both displays by user_rotation even with auto-rotate on; 0 is the natural orientation.
            format!(
                "{release}settings put system accelerometer_rotation 1 && settings put system user_rotation 0"
            )
        }
    }
}

fn done_message(lock: RotationLock, fixed: bool) -> &'static str {
    match (lock, fixed) {
        (RotationLock::Auto, _) => "Auto-rotate is on",
        (RotationLock::Portrait, true) => "Locked in portrait",
        (RotationLock::Landscape, true) => "Locked in landscape",
        (RotationLock::Portrait, false) => {
            "Locked in portrait. Before Android 10, apps that ask for landscape still rotate it"
        }
        (RotationLock::Landscape, false) => {
            "Locked in landscape. Before Android 10, apps that ask for portrait still rotate it"
        }
    }
}

async fn apply(sel: &DeviceSel, lock: RotationLock) -> Result<&'static str, RotationError> {
    let probe = run(sel, "echo sdk=$(getprop ro.build.version.sdk); wm size").await?;
    let text = String::from_utf8_lossy(&probe.stdout);
    let display =
        parse_display(&text).ok_or_else(|| RotationError::Probe(text.trim().to_owned()))?;
    run(sel, &lock_command(lock, &display)).await?;
    Ok(done_message(lock, display.sdk >= FIXED_ROTATION_SDK))
}

#[tauri::command]
pub async fn set_rotation_lock(
    serial: String,
    lock: RotationLock,
) -> Result<String, RotationError> {
    let sel = DeviceSel::Serial(serial.clone());
    match apply(&sel, lock).await {
        Ok(message) => {
            tracing::info!(%serial, ?lock, "{message}");
            Ok(message.to_owned())
        }
        Err(e) => {
            tracing::warn!(%serial, ?lock, "rotation lock failed: {e}");
            Err(e)
        }
    }
}
