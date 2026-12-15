//! The tray lamp: a filled circle drawn at run time in the lamp colours of the web's tokens
//! (`packages/ui/src/tokens.css`: `--run`, `--stop`, `--bg-4`), so the app ships no lamp bitmaps.

use crate::health::{HealthState, Lamp, Reason};

/// The tray icon's side in pixels; Windows scales it to the taskbar's DPI.
pub const SIZE: u32 = 32;

/// The menu's inactive "Server: …" line, which follows the lamp (contracts §129, Tray): running
/// while it is green, not answering while it is grey, "needs attention" while it is red (it answers,
/// but not as the pinned server; the tooltip and the window say how).
pub fn server_line(state: &HealthState) -> &'static str {
    match (state.lamp, state.reason) {
        (Lamp::Green, _) => "Server: running",
        (Lamp::Grey, Reason::Checking) => "Server: checking…",
        (Lamp::Grey, _) => "Server: not answering",
        (Lamp::Red, _) => "Server: needs attention",
    }
}

/// RGBA of a lamp colour.
pub fn colour(lamp: Lamp) -> [u8; 4] {
    match lamp {
        Lamp::Green => [0x3b, 0xe3, 0x7f, 0xff], // --run
        Lamp::Red => [0xff, 0x5f, 0x52, 0xff],   // --stop
        Lamp::Grey => [0x9a, 0x9b, 0x98, 0xff],  // --bg-4 darkened to read on a light taskbar
    }
}

/// A `SIZE`×`SIZE` RGBA image: a lamp disc with a thin darker rim, transparent corners.
pub fn lamp_rgba(lamp: Lamp) -> Vec<u8> {
    let fill = colour(lamp);
    let rim = [
        (fill[0] as u16 * 55 / 100) as u8,
        (fill[1] as u16 * 55 / 100) as u8,
        (fill[2] as u16 * 55 / 100) as u8,
        0xff,
    ];
    let centre = SIZE as f32 / 2.0;
    let radius = SIZE as f32 / 2.0 - 1.5;
    let rim_width = 1.5;
    let mut rgba = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    for y in 0..SIZE {
        for x in 0..SIZE {
            let dx = x as f32 + 0.5 - centre;
            let dy = y as f32 + 0.5 - centre;
            let distance = (dx * dx + dy * dy).sqrt();
            // Anti-aliased edge: alpha fades over one pixel at the rim.
            let coverage = (radius - distance + 0.5).clamp(0.0, 1.0);
            let colour = if distance > radius - rim_width {
                rim
            } else {
                fill
            };
            rgba.extend_from_slice(&[
                colour[0],
                colour[1],
                colour[2],
                (colour[3] as f32 * coverage) as u8,
            ]);
        }
    }
    rgba
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixel(rgba: &[u8], x: u32, y: u32) -> [u8; 4] {
        let i = ((y * SIZE + x) * 4) as usize;
        [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
    }

    #[test]
    fn disc_has_the_lamp_colour_in_the_middle_and_nothing_in_the_corners() {
        for lamp in [Lamp::Green, Lamp::Grey, Lamp::Red] {
            let rgba = lamp_rgba(lamp);
            assert_eq!(rgba.len(), (SIZE * SIZE * 4) as usize);
            assert_eq!(pixel(&rgba, SIZE / 2, SIZE / 2), colour(lamp));
            assert_eq!(pixel(&rgba, 0, 0)[3], 0);
            assert_eq!(pixel(&rgba, SIZE - 1, SIZE - 1)[3], 0);
        }
    }

    #[test]
    fn rim_is_darker_than_the_fill() {
        let rgba = lamp_rgba(Lamp::Green);
        let edge = pixel(&rgba, SIZE / 2, 2);
        let fill = colour(Lamp::Green);
        assert!(edge[3] > 0, "the rim is drawn");
        assert!(edge[1] < fill[1], "the rim is darker: {edge:?} vs {fill:?}");
    }

    #[test]
    fn the_server_line_follows_the_lamp() {
        use crate::health::{lamp_for, Probe};
        let green = lamp_for(
            &Probe::Answered(crate::health::HealthBody {
                version: "0.18.0".into(),
                instance_id: "A".into(),
                fingerprint: "sha256:x".into(),
                ..Default::default()
            }),
            Some("A"),
            Some("sha256:x"),
            1,
        );
        assert_eq!(server_line(&green), "Server: running");
        let grey = lamp_for(&Probe::Unreachable("refused".into()), Some("A"), None, 1);
        assert_eq!(server_line(&grey), "Server: not answering");
        let restoring = lamp_for(&Probe::Status(503), Some("A"), None, 1);
        assert_eq!(server_line(&restoring), "Server: not answering");
        let red = lamp_for(&Probe::Tls("not trusted".into()), Some("A"), None, 1);
        assert_eq!(server_line(&red), "Server: needs attention");
        assert_eq!(server_line(&HealthState::checking()), "Server: checking…");
    }

    #[test]
    fn three_lamps_differ() {
        let green = lamp_rgba(Lamp::Green);
        assert_ne!(green, lamp_rgba(Lamp::Grey));
        assert_ne!(green, lamp_rgba(Lamp::Red));
    }
}
