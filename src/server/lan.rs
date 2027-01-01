//! `--lan`: reach a local server from a phone on the same network, with a QR code to scan.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};

use qrcode::{Color, EcLevel, QrCode};

/// This machine's address on the local network, if it has one.
///
/// Connecting a UDP socket only asks the system which interface it would use; nothing is sent.
pub fn lan_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

/// The lines printed when a server starts on `addr`. A server on every interface also names
/// its network address, and `qr` adds the code.
pub fn banner(what: &str, addr: SocketAddr, qr: bool) -> String {
    banner_for(what, addr, qr, lan_ip())
}

fn banner_for(what: &str, addr: SocketAddr, qr: bool, lan: Option<IpAddr>) -> String {
    if !addr.ip().is_unspecified() {
        return format!("{what} → http://{addr}");
    }
    let port = addr.port();
    let local = format!("{what} → http://localhost:{port}");
    let Some(ip) = lan else {
        return format!(
            "{local}\nNo network address found: connect this computer to Wi-Fi or a LAN to open it on a phone."
        );
    };
    let url = format!("http://{}", SocketAddr::new(ip, port));
    let network = format!("{local}\nOn your network → {url}");
    match qr.then(|| qr_code(&url)).flatten() {
        Some(code) => {
            format!("{network}\n\n{code}\nScan with a phone on the same Wi-Fi. Anyone on this network can open it.")
        }
        None => network,
    }
}

/// `text` as a QR code, two modules per character. Light modules are drawn, so it reads on a
/// dark background; the colour codes make that background dark on light terminals too.
pub fn qr_code(text: &str) -> Option<String> {
    const QUIET: usize = 2;
    let code = QrCode::with_error_correction_level(text, EcLevel::L).ok()?;
    let width = code.width();
    let size = width + 2 * QUIET;
    let light = |x: usize, y: usize| {
        let inside = (QUIET..QUIET + width).contains(&x) && (QUIET..QUIET + width).contains(&y);
        !inside || code[(x - QUIET, y - QUIET)] == Color::Light
    };
    let mut out = String::new();
    for y in (0..size).step_by(2) {
        out.push_str("\x1b[97;40m");
        for x in 0..size {
            out.push(match (light(x, y), y + 1 < size && light(x, y + 1)) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        out.push_str("\x1b[0m\n");
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    #[test]
    fn a_loopback_server_prints_the_line_it_always_did() {
        for qr in [false, true] {
            let out = banner_for("forge dev", addr("127.0.0.1:3000"), qr, Some([192, 168, 1, 20].into()));
            assert_eq!(out, "forge dev → http://127.0.0.1:3000");
        }
    }

    #[test]
    fn every_interface_names_an_address_a_phone_can_open() {
        let lan = Some([192, 168, 1, 20].into());
        let plain = banner_for("forge dev", addr("0.0.0.0:3000"), false, lan);
        assert_eq!(plain, "forge dev → http://localhost:3000\nOn your network → http://192.168.1.20:3000");
        let qr = banner_for("forge dev", addr("0.0.0.0:3000"), true, lan);
        assert!(qr.starts_with(&plain) && qr.contains('█'), "{qr}");
        assert!(banner_for("forge dev", addr("[::]:3000"), true, None).contains("No network address"));
    }

    #[test]
    fn the_code_is_square_with_a_quiet_zone() {
        let out = qr_code("http://192.168.1.20:3000").unwrap();
        let rows: Vec<Vec<char>> = out
            .lines()
            .map(|l| l.trim_start_matches("\x1b[97;40m").trim_end_matches("\x1b[0m").chars().collect())
            .collect();
        // Version 2 (25 modules) plus two quiet modules on each side, two rows per line.
        assert_eq!((rows.len(), rows[0].len()), (15, 29));
        assert!(rows.iter().all(|r| r.len() == 29 && r[0] == '█' || r[0] == '▀'));
        assert!(rows[0].iter().all(|c| *c == '█'));
    }
}
