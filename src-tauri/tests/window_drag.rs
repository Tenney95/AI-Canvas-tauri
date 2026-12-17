//! Exercise the vendored drag decisions without creating a window or injecting mouse input.
#![cfg(all(windows, feature = "tauri-channel-tests"))]

use tauri::window::drag_message;

#[test]
fn interrupted_move_and_resize_do_not_consume_the_next_press() {
    // Drop the first request without ever acknowledging WM_EXITSIZEMOVE.
    let left = || serde_json::from_str("\"West\"").unwrap();
    assert_eq!(drag_message(None, 0, 0, true), Some((2, 0)));
    assert_eq!(drag_message(Some(left()), 0, 0, true), Some((10, 0)));
    assert_eq!(drag_message(None, 0, 0, true), Some((2, 0)));
    assert_eq!(drag_message(Some(left()), 0, 0, false), None);
    assert_eq!(drag_message(None, 0, 0, false), None);
    assert_eq!(drag_message(Some(left()), 0, 0, true), Some((10, 0)));
}

#[test]
fn directions_match_windows_hit_tests() {
    use windows::Win32::UI::WindowsAndMessaging::*;
    for (direction, hit) in [
        ("West", HTLEFT),
        ("East", HTRIGHT),
        ("North", HTTOP),
        ("NorthWest", HTTOPLEFT),
        ("NorthEast", HTTOPRIGHT),
        ("South", HTBOTTOM),
        ("SouthWest", HTBOTTOMLEFT),
        ("SouthEast", HTBOTTOMRIGHT),
    ] {
        let parsed = serde_json::from_value(serde_json::json!(direction)).unwrap();
        assert_eq!(
            drag_message(Some(parsed), 12, 34, true),
            Some((hit, 34 << 16 | 12))
        );
    }
}

#[test]
fn movement_preserves_signed_screen_coordinates() {
    use windows::Win32::UI::WindowsAndMessaging::HTCAPTION;
    for (x, y) in [(-1920, 57), (144, -1080), (-1, -1), (-32768, 32767)] {
        let (hit, packed) = drag_message(None, x, y, true).unwrap();
        assert_eq!(hit, HTCAPTION);
        assert_eq!(packed as i16 as i32, x);
        assert_eq!((packed >> 16) as i16 as i32, y);
    }
}
