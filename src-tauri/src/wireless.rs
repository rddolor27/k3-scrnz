use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use thiserror::Error;
use tokio::io::AsyncReadExt;
use tokio::sync::Notify;

use crate::adb::{self, AdbError, AdbServer, DeviceSel, DeviceState, MdnsKind, MdnsService};
use crate::config::{ConfigError, ConfigStore};
use crate::devices::{DeviceHub, DeviceView};

const SCAN_EVERY: Duration = Duration::from_secs(2);
const AUTO_RETRY: Duration = Duration::from_secs(30);
const SHELL_TIMEOUT: Duration = Duration::from_secs(10);
const SERIAL_WAIT: Duration = Duration::from_secs(3);
const PAIRED_WAIT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(500);
const TCPIP_PORT: u16 = 5555;
const TCPIP_BACK: Duration = Duration::from_secs(20);
const TLS_SUFFIX: &str = "._adb-tls-connect._tcp";
const LEGACY_SUFFIX: &str = "._adb._tcp";

#[derive(Debug, Error)]
pub enum WirelessError {
    #[error(transparent)]
    Adb(#[from] AdbError),
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error("enter an address such as 192.168.1.20:5555")]
    BadAddress,
    #[error("enter the IP address and port from the pairing dialog, such as 192.168.1.20:37123")]
    BadPairAddress,
    #[error("enter the 6-digit pairing code shown on the device")]
    BadCode,
    #[error("{0}")]
    Connect(String),
    #[error(
        "the device didn't accept this PC: allow debugging in the prompt on its screen, or pair it with a code first if it uses Wireless debugging"
    )]
    Unauthorized,
    #[error("pairing failed: {0}")]
    Pair(String),
    #[error(
        "this device is connected through Wireless debugging; turn that off on the device to disconnect it"
    )]
    NotDisconnectable,
    #[error("{0} is not an online USB device")]
    NotUsb(String),
    #[error("the device has no Wi-Fi or Ethernet address")]
    NoAddress,
    #[error("the device refused TCP mode: {0}")]
    Tcpip(String),
    #[error("the device did not answer at {0}; check that it is on the same network as this PC")]
    NotBack(String),
    #[error("the device did not answer in time")]
    Timeout,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WirelessView {
    pub discovery: bool,
    pub devices: Vec<WirelessDevice>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WirelessDevice {
    pub id: String,
    pub name: String,
    pub serial: Option<String>,
    pub address: Option<String>,
    pub secure: bool,
    pub pair_address: Option<String>,
    pub connected: Option<String>,
    pub auto: bool,
}

#[derive(Default)]
struct Scan {
    reachable: bool,
    discovery: bool,
    services: Vec<MdnsService>,
    view: WirelessView,
    attempts: HashMap<String, Instant>,
    connecting: HashSet<String>,
}

pub struct WirelessHub {
    app: AppHandle,
    config: Arc<ConfigStore>,
    devices: Arc<DeviceHub>,
    server: AdbServer,
    scan: Mutex<Scan>,
    rescan: Notify,
}

impl WirelessHub {
    pub fn new(app: AppHandle, config: Arc<ConfigStore>, devices: Arc<DeviceHub>) -> Self {
        Self {
            app,
            config,
            devices,
            server: AdbServer::default(),
            scan: Mutex::new(Scan::default()),
            rescan: Notify::new(),
        }
    }

    pub fn view(&self) -> WirelessView {
        lock(&self.scan).view.clone()
    }

    async fn scan(&self) {
        let services = match self.server.mdns_services().await {
            Ok(services) => services,
            Err(e) => {
                let mut scan = lock(&self.scan);
                if scan.reachable {
                    tracing::debug!("network discovery unavailable: {e}");
                }
                scan.reachable = false;
                scan.discovery = false;
                scan.services.clear();
                return;
            }
        };
        let checked = lock(&self.scan).reachable;
        let discovery = if checked {
            None
        } else {
            Some(match self.server.mdns_check().await {
                Ok(reply) if !reply.starts_with("ERROR") => {
                    tracing::info!("network discovery available: {}", reply.trim());
                    true
                }
                Ok(reply) => {
                    tracing::warn!("network discovery is off in adb: {}", reply.trim());
                    false
                }
                Err(e) => {
                    tracing::warn!("network discovery check failed: {e}");
                    false
                }
            })
        };
        let mut scan = lock(&self.scan);
        if let Some(discovery) = discovery {
            scan.reachable = true;
            scan.discovery = discovery;
        }
        log_changes(&scan.services, &services);
        scan.services = services;
    }

    // Only the scan task publishes, so views are emitted in order.
    fn publish(&self) -> Vec<String> {
        let views = self.devices.views();
        let names = self.config.names();
        let auto = self.config.wireless_auto();
        let now = Instant::now();
        let mut scan = lock(&self.scan);
        let view = build_view(&scan.services, scan.discovery, &views, &names, &auto);
        scan.attempts
            .retain(|_, at| now.duration_since(*at) < AUTO_RETRY);
        let mut wanted = Vec::new();
        for device in &view.devices {
            let Some(address) = auto_address(device, &views) else {
                continue;
            };
            if scan.attempts.contains_key(&address) || scan.connecting.contains(&address) {
                continue;
            }
            scan.attempts.insert(address.clone(), now);
            scan.connecting.insert(address.clone());
            wanted.push(address);
        }
        let changed = scan.view != view;
        if changed {
            scan.view = view.clone();
        }
        drop(scan);
        if changed && let Err(e) = self.app.emit("wireless-changed", view) {
            tracing::warn!("can't emit wireless-changed: {e}");
        }
        wanted
    }

    async fn auto_connect(self: Arc<Self>, address: String) {
        match self.server.connect_device(&address).await {
            Ok(reply) => match connected_serial(&reply) {
                Some(serial) => {
                    tracing::info!(%address, %serial, "reconnected a remembered Wi-Fi device");
                }
                None => tracing::warn!(%address, "auto-connect failed: {}", reply.trim()),
            },
            Err(e) => tracing::warn!(%address, "auto-connect failed: {e}"),
        }
        lock(&self.scan).connecting.remove(&address);
        self.rescan.notify_one();
    }

    pub async fn connect(&self, input: &str) -> Result<String, WirelessError> {
        let address = connect_address(input).ok_or(WirelessError::BadAddress)?;
        tracing::info!(%address, "connecting over Wi-Fi");
        let reply = self.server.connect_device(&address).await?;
        let Some(serial) = connected_serial(&reply) else {
            tracing::warn!(%address, "connect failed: {}", reply.trim());
            return Err(if reply.starts_with("failed to authenticate") {
                WirelessError::Unauthorized
            } else {
                WirelessError::Connect(reply.trim().to_owned())
            });
        };
        tracing::info!(%address, %serial, "connected over Wi-Fi");
        self.remember(&address, &serial).await;
        self.rescan.notify_one();
        Ok(serial)
    }

    async fn remember(&self, address: &str, serial: &str) {
        let Some(hardware) = self.hardware_serial(address, serial).await else {
            tracing::debug!(%serial, "device serial unknown; not remembered for auto-connect");
            return;
        };
        if let Err(e) = self.config.set_wireless_auto(hardware, true).await {
            tracing::warn!(%serial, "can't remember the device for auto-connect: {e}");
        }
    }

    async fn hardware_serial(&self, address: &str, serial: &str) -> Option<String> {
        let known = lock(&self.scan)
            .view
            .devices
            .iter()
            .find(|d| {
                d.address.as_deref() == Some(address) || d.connected.as_deref() == Some(serial)
            })
            .and_then(|d| d.serial.clone());
        if known.is_some() {
            return known;
        }
        if let Some(instance) = serial.strip_suffix(TLS_SUFFIX) {
            return hardware_serial_of(instance, MdnsKind::Connect);
        }
        // A fresh TCP transport takes a moment to come online.
        let sel = DeviceSel::Serial(serial.to_owned());
        let deadline = Instant::now() + SERIAL_WAIT;
        loop {
            let read = tokio::time::timeout(
                SHELL_TIMEOUT,
                adb::shell(&self.server, &sel, "getprop ro.serialno"),
            )
            .await;
            if let Ok(Ok(out)) = read {
                let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
                return (!text.is_empty()).then_some(text);
            }
            if Instant::now() >= deadline {
                return None;
            }
            tokio::time::sleep(POLL).await;
        }
    }

    pub async fn disconnect(&self, serial: &str) -> Result<(), WirelessError> {
        if !is_address(serial) {
            return Err(WirelessError::NotDisconnectable);
        }
        // Forget first, or the next scan reconnects it.
        if let Some(hardware) = self.hardware_serial(serial, serial).await {
            self.config.set_wireless_auto(hardware, false).await?;
        }
        let reply = self.server.disconnect_device(serial).await?;
        tracing::info!(%serial, "{}", reply.trim());
        self.rescan.notify_one();
        Ok(())
    }

    pub async fn pair(&self, input: &str, code: &str) -> Result<Option<String>, WirelessError> {
        let address = pair_address(input).ok_or(WirelessError::BadPairAddress)?;
        let code = code.trim();
        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err(WirelessError::BadCode);
        }
        tracing::info!(%address, "pairing over Wi-Fi");
        let message = match self.server.pair(&address, code).await {
            Ok(message) => message,
            Err(AdbError::Fail(reason)) => {
                tracing::warn!(%address, "pairing failed: {reason}");
                let reason = reason.strip_prefix("Failed: ").unwrap_or(&reason);
                return Err(WirelessError::Pair(reason.to_owned()));
            }
            Err(e) => return Err(e.into()),
        };
        tracing::info!(%address, "{}", message.trim());
        let Some(guid) = paired_guid(&message) else {
            return Ok(None);
        };
        if let Some(hardware) = hardware_serial_of(guid, MdnsKind::Connect)
            && let Err(e) = self.config.set_wireless_auto(hardware, true).await
        {
            tracing::warn!(%guid, "can't remember the device for auto-connect: {e}");
        }
        // adb connects a freshly paired device itself once it has seen its connect service.
        let serial = format!("{guid}{TLS_SUFFIX}");
        let deadline = Instant::now() + PAIRED_WAIT;
        while Instant::now() < deadline {
            if self
                .devices
                .views()
                .iter()
                .any(|v| v.serial == serial && !v.gone)
            {
                self.rescan.notify_one();
                return Ok(Some(serial));
            }
            tokio::time::sleep(POLL).await;
        }
        let connect = lock(&self.scan)
            .services
            .iter()
            .find(|s| s.instance == guid && s.kind == MdnsKind::Connect)
            .map(|s| s.address.clone());
        match connect {
            Some(address) => self.connect(&address).await.map(Some),
            None => Ok(None),
        }
    }

    pub async fn switch_to_wifi(&self, serial: &str) -> Result<String, WirelessError> {
        let usb = self.devices.views().iter().any(|v| {
            v.serial == serial
                && !v.gone
                && v.state == DeviceState::Device
                && !is_wireless(&v.serial)
                && !v.serial.starts_with("emulator-")
        });
        if !usb {
            return Err(WirelessError::NotUsb(serial.to_owned()));
        }
        let sel = DeviceSel::Serial(serial.to_owned());
        let routes =
            tokio::time::timeout(SHELL_TIMEOUT, adb::shell(&self.server, &sel, "ip route"))
                .await
                .map_err(|_| WirelessError::Timeout)??;
        let ip =
            device_ip(&String::from_utf8_lossy(&routes.stdout)).ok_or(WirelessError::NoAddress)?;
        let address = format!("{ip}:{TCPIP_PORT}");
        if let Err(e) = self.config.set_wireless_auto(serial.to_owned(), true).await {
            tracing::warn!(serial, "can't remember the device for auto-connect: {e}");
        }
        tracing::info!(serial, %address, "restarting adb on the device in TCP mode");
        let reply = self.tcpip(&sel).await?;
        if !reply.starts_with("restarting") {
            return Err(WirelessError::Tcpip(reply));
        }
        let deadline = Instant::now() + TCPIP_BACK;
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            match self.server.connect_device(&address).await {
                Ok(reply) => {
                    if let Some(wifi) = connected_serial(&reply) {
                        tracing::info!(serial, %wifi, "connected over Wi-Fi");
                        self.rescan.notify_one();
                        return Ok(wifi);
                    }
                    tracing::debug!(%address, "not back yet: {}", reply.trim());
                }
                Err(e) => tracing::debug!(%address, "not back yet: {e}"),
            }
            if Instant::now() >= deadline {
                tracing::warn!(serial, %address, "the device did not come back over Wi-Fi");
                return Err(WirelessError::NotBack(address));
            }
        }
    }

    // adbd restarts right after its reply, so the stream may end in an error.
    async fn tcpip(&self, sel: &DeviceSel) -> Result<String, WirelessError> {
        let mut stream = self
            .server
            .open(sel, &format!("tcpip:{TCPIP_PORT}"))
            .await?;
        let mut reply = Vec::new();
        let read = tokio::time::timeout(SHELL_TIMEOUT, stream.read_to_end(&mut reply)).await;
        match read {
            Ok(Ok(_)) => {}
            Ok(Err(e)) if !reply.is_empty() => tracing::debug!("tcpip stream ended: {e}"),
            Ok(Err(e)) => return Err(AdbError::from(e).into()),
            Err(_) if !reply.is_empty() => {}
            Err(_) => return Err(WirelessError::Timeout),
        }
        Ok(String::from_utf8_lossy(&reply).trim().to_owned())
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn start(hub: Arc<WirelessHub>) {
    tauri::async_runtime::spawn(async move {
        tracing::info!("wireless discovery started");
        let mut tick = tokio::time::interval(SCAN_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                () = hub.rescan.notified() => {}
            }
            hub.scan().await;
            for address in hub.publish() {
                tauri::async_runtime::spawn(Arc::clone(&hub).auto_connect(address));
            }
        }
    });
}

fn log_changes(before: &[MdnsService], after: &[MdnsService]) {
    for s in after.iter().filter(|s| !before.contains(s)) {
        tracing::info!(instance = %s.instance, kind = ?s.kind, address = %s.address, "found on the network");
    }
    for s in before.iter().filter(|s| !after.contains(s)) {
        tracing::info!(instance = %s.instance, kind = ?s.kind, address = %s.address, "gone from the network");
    }
}

#[derive(Default)]
struct Group {
    serial: Option<String>,
    connect: Option<String>,
    legacy: Option<String>,
    pairing: Option<String>,
    transports: Vec<String>,
}

fn build_view(
    services: &[MdnsService],
    discovery: bool,
    views: &[DeviceView],
    names: &BTreeMap<String, String>,
    auto: &HashSet<String>,
) -> WirelessView {
    let mut groups: BTreeMap<String, Group> = BTreeMap::new();
    for service in services {
        // adb ignores these too: the emulator is already connected as emulator-NNNN.
        if service.instance.starts_with("adb-EMULATOR") {
            continue;
        }
        let serial = hardware_serial_of(&service.instance, service.kind);
        let key = serial.clone().unwrap_or_else(|| service.instance.clone());
        let group = groups.entry(key).or_default();
        group.serial = serial;
        match service.kind {
            MdnsKind::Connect => {
                group.connect = Some(service.address.clone());
                group
                    .transports
                    .push(format!("{}{TLS_SUFFIX}", service.instance));
                group.transports.push(service.address.clone());
            }
            MdnsKind::Legacy => {
                group.legacy = Some(service.address.clone());
                group
                    .transports
                    .push(format!("{}{LEGACY_SUFFIX}", service.instance));
                group.transports.push(service.address.clone());
            }
            MdnsKind::Pairing => group.pairing = Some(service.address.clone()),
        }
    }

    let live = |serial: &str| views.iter().find(|v| v.serial == serial && !v.gone);
    let mut matched: HashSet<&str> = HashSet::new();
    let mut devices = Vec::with_capacity(groups.len());
    for (id, group) in groups {
        let tab = group
            .transports
            .iter()
            .find_map(|serial| live(serial.as_str()));
        if let Some(tab) = tab {
            matched.insert(tab.serial.as_str());
        }
        let usb = group.serial.as_deref().and_then(live);
        let name = group
            .serial
            .as_ref()
            .and_then(|serial| names.get(serial))
            .cloned()
            .or_else(|| usb.map(|v| v.name.clone()))
            .or_else(|| tab.map(|v| v.name.clone()))
            .or_else(|| group.serial.clone())
            .unwrap_or_else(|| id.clone());
        devices.push(WirelessDevice {
            name,
            auto: group.serial.as_ref().is_some_and(|s| auto.contains(s)),
            secure: group.legacy.is_none() && group.connect.is_some(),
            address: group.legacy.or(group.connect),
            pair_address: group.pairing,
            connected: tab.map(|v| v.serial.clone()),
            serial: group.serial,
            id,
        });
    }

    for view in views
        .iter()
        .filter(|v| !v.gone && is_wireless(&v.serial) && !matched.contains(v.serial.as_str()))
    {
        let serial = view
            .serial
            .strip_suffix(TLS_SUFFIX)
            .and_then(|instance| hardware_serial_of(instance, MdnsKind::Connect))
            .or_else(|| {
                view.serial
                    .strip_suffix(LEGACY_SUFFIX)
                    .and_then(|instance| hardware_serial_of(instance, MdnsKind::Legacy))
            });
        devices.push(WirelessDevice {
            id: view.serial.clone(),
            name: serial
                .as_ref()
                .and_then(|s| names.get(s))
                .cloned()
                .unwrap_or_else(|| view.name.clone()),
            auto: serial.as_ref().is_some_and(|s| auto.contains(s)),
            serial,
            address: is_address(&view.serial).then(|| view.serial.clone()),
            secure: view.serial.ends_with(TLS_SUFFIX),
            pair_address: None,
            connected: Some(view.serial.clone()),
        });
    }

    devices.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    WirelessView { discovery, devices }
}

// adb reconnects paired TLS devices by itself but never auto-connects `_adb._tcp`.
fn auto_address(device: &WirelessDevice, views: &[DeviceView]) -> Option<String> {
    if !device.auto || device.secure || device.connected.is_some() {
        return None;
    }
    let serial = device.serial.as_deref()?;
    if views.iter().any(|v| v.serial == serial && !v.gone) {
        return None;
    }
    device.address.clone()
}

fn connected_serial(reply: &str) -> Option<String> {
    let reply = reply.trim();
    reply
        .strip_prefix("connected to ")
        .or_else(|| reply.strip_prefix("already connected to "))
        .map(str::to_owned)
}

fn paired_guid(message: &str) -> Option<&str> {
    let start = message.find("[guid=")? + "[guid=".len();
    let rest = &message[start..];
    let guid = &rest[..rest.find(']')?];
    (!guid.is_empty()).then_some(guid)
}

// Instances are `adb-<serialno>` for `_adb._tcp` and `adb-<serialno>-<6 random>` for the TLS services.
fn hardware_serial_of(instance: &str, kind: MdnsKind) -> Option<String> {
    let rest = instance.strip_prefix("adb-")?;
    let serial = match kind {
        MdnsKind::Legacy => rest,
        MdnsKind::Connect | MdnsKind::Pairing => {
            let (serial, guid) = rest.rsplit_once('-')?;
            if guid.len() != 6 || !guid.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return None;
            }
            serial
        }
    };
    (!serial.is_empty()).then(|| serial.to_owned())
}

fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn split_port(text: &str) -> Option<(&str, u16)> {
    let (host, port) = text.rsplit_once(':')?;
    let port = port.parse::<u16>().ok().filter(|port| *port > 0)?;
    valid_host(host).then_some((host, port))
}

fn connect_address(input: &str) -> Option<String> {
    let input = input.trim();
    if let Some((host, port)) = split_port(input) {
        return Some(format!("{host}:{port}"));
    }
    valid_host(input).then(|| format!("{input}:{TCPIP_PORT}"))
}

fn pair_address(input: &str) -> Option<String> {
    split_port(input.trim()).map(|(host, port)| format!("{host}:{port}"))
}

fn is_address(serial: &str) -> bool {
    split_port(serial).is_some()
}

fn is_wireless(serial: &str) -> bool {
    is_address(serial) || serial.ends_with(TLS_SUFFIX) || serial.ends_with(LEGACY_SUFFIX)
}

// `ip route` lines look like `192.168.0.0/24 dev wlan0 proto kernel scope link src 192.168.0.103`.
fn device_ip(routes: &str) -> Option<Ipv4Addr> {
    let mut best: Option<(u8, Ipv4Addr)> = None;
    for line in routes.lines() {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        let after = |key: &str| {
            tokens
                .iter()
                .position(|t| *t == key)
                .and_then(|i| tokens.get(i + 1))
                .copied()
        };
        let (Some(dev), Some(src)) = (after("dev"), after("src")) else {
            continue;
        };
        let rank = if dev.starts_with("wlan") {
            0
        } else if dev.starts_with("eth") {
            1
        } else {
            continue;
        };
        let Ok(ip) = src.parse::<Ipv4Addr>() else {
            continue;
        };
        if ip.is_loopback() || ip.is_link_local() {
            continue;
        }
        if best.is_none_or(|(known, _)| rank < known) {
            best = Some((rank, ip));
        }
    }
    best.map(|(_, ip)| ip)
}

#[tauri::command]
pub fn get_wireless(hub: State<'_, Arc<WirelessHub>>) -> WirelessView {
    hub.view()
}

#[tauri::command]
pub async fn connect_wireless(
    hub: State<'_, Arc<WirelessHub>>,
    address: String,
) -> Result<String, String> {
    hub.connect(&address).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn disconnect_wireless(
    hub: State<'_, Arc<WirelessHub>>,
    serial: String,
) -> Result<(), String> {
    hub.disconnect(&serial).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pair_wireless(
    hub: State<'_, Arc<WirelessHub>>,
    address: String,
    code: String,
) -> Result<Option<String>, String> {
    hub.pair(&address, &code).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn switch_to_wifi(
    hub: State<'_, Arc<WirelessHub>>,
    serial: String,
) -> Result<String, String> {
    hub.switch_to_wifi(&serial).await.map_err(|e| e.to_string())
}
