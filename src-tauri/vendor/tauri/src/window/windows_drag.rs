// SPDX-License-Identifier: Apache-2.0 OR MIT

use super::{Runtime, Window};
use tauri_runtime::ResizeDirection;
use windows::Win32::{
  Foundation::{LPARAM, POINT, WPARAM},
  UI::{
    Input::KeyboardAndMouse::{GetAsyncKeyState, ReleaseCapture, VK_LBUTTON, VK_RBUTTON},
    WindowsAndMessaging::{
      GetCursorPos, GetForegroundWindow, GetSystemMetrics, HTBOTTOM, HTBOTTOMLEFT, HTBOTTOMRIGHT,
      HTCAPTION, HTLEFT, HTRIGHT, HTTOP, HTTOPLEFT, HTTOPRIGHT, PostMessageW, SM_SWAPBUTTON,
      WM_NCLBUTTONDOWN,
    },
  },
};

/// Compute a single WM_NCLBUTTONDOWN request. Both coordinates are signed screen pixels.
pub fn drag_message(
  direction: Option<ResizeDirection>,
  x: i32,
  y: i32,
  primary_down: bool,
) -> Option<(u32, isize)> {
  if !primary_down {
    return None;
  }
  let hit = match direction {
    None => HTCAPTION,
    Some(ResizeDirection::North) => HTTOP,
    Some(ResizeDirection::NorthEast) => HTTOPRIGHT,
    Some(ResizeDirection::East) => HTRIGHT,
    Some(ResizeDirection::SouthEast) => HTBOTTOMRIGHT,
    Some(ResizeDirection::South) => HTBOTTOM,
    Some(ResizeDirection::SouthWest) => HTBOTTOMLEFT,
    Some(ResizeDirection::West) => HTLEFT,
    Some(ResizeDirection::NorthWest) => HTTOPLEFT,
  };
  let position = u32::from(x as u16) | (u32::from(y as u16) << 16);
  Some((hit, position as isize))
}

// Tao 0.37.3 sets its shared dragging flag before posting the message. A cancelled
// press may never enter the system move loop, so WM_EXITSIZEMOVE may never arrive.
// Let Windows own the operation without keeping a flag across presses.
pub(super) fn start<R: Runtime>(
  window: &Window<R>,
  direction: Option<ResizeDirection>,
) -> crate::Result<()> {
  let target = window.clone();
  window.run_on_main_thread(move || {
    let Ok(hwnd) = target.hwnd() else { return };
    let mut point = POINT::default();
    // SAFETY: use the live target's HWND on its UI thread, no borrowed data in the message.
    unsafe {
      if GetForegroundWindow() != hwnd || GetCursorPos(&mut point).is_err() {
        return;
      }
      // GetAsyncKeyState reports the physical button, even for a swapped primary button.
      let primary = if GetSystemMetrics(SM_SWAPBUTTON) == 0 {
        VK_LBUTTON
      } else {
        VK_RBUTTON
      };
      let down = GetAsyncKeyState(i32::from(primary.0)) < 0;
      let Some((hit, position)) = drag_message(direction, point.x, point.y, down) else {
        return;
      };
      let _ = ReleaseCapture();
      if let Err(error) = PostMessageW(
        Some(hwnd),
        WM_NCLBUTTONDOWN,
        WPARAM(hit as usize),
        LPARAM(position),
      ) {
        eprintln!("Failed to start main window drag: {error}");
      }
    }
  })
}
