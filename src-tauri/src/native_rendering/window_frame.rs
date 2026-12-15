//! The WebView keeps the tint and reflections. The desktop compositor paints only
//! the outline underneath it, never the canvas or the floating sidebar gutter.
use super::{NativeRenderingState, WindowFrame};
use std::{cell::RefCell, sync::atomic::Ordering};
use tauri::{Manager, WebviewWindow};
use windows::{
    core::{factory, Interface, Result as WinResult},
    Foundation::Numerics::{Vector2, Vector3},
    System::{DispatcherQueue, DispatcherQueueController},
    Win32::{
        Foundation::{BOOL, HWND},
        Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_HOSTBACKDROPBRUSH},
        System::WinRT::{
            Composition::{ICompositionCapabilitiesInteropFactory, ICompositorDesktopInterop},
            CreateDispatcherQueueController, DispatcherQueueOptions, DQTAT_COM_NONE,
            DQTYPE_THREAD_CURRENT,
        },
    },
    UI::Composition::{
        CompositionCapabilities, CompositionRoundedRectangleGeometry, Compositor, ContainerVisual,
        Desktop::DesktopWindowTarget, SpriteVisual, Visual,
    },
};

struct Ring {
    left: f32,
    size: Vector2,
    radius: f32,
    stroke: f32,
    opacity: f32,
}

impl WindowFrame {
    fn ring(self, width: u32, height: u32, opaque: bool) -> Option<Ring> {
        if opaque
            || ![self.scale, self.width, self.left, self.radius, self.blur]
                .into_iter()
                .all(f32::is_finite)
            || self.scale <= 0.0
            || self.width <= 0.0
            || self.blur <= 0.0
        {
            return None;
        }
        let scale = self.scale.min(10.0);
        let left = self.left.clamp(0.0, 30.0) * scale;
        let stroke = self.width.min(16.0) * scale;
        let size = Vector2 {
            X: width as f32 - left,
            Y: height as f32,
        };
        if size.X.min(size.Y) <= 2.0 * stroke {
            return None;
        }
        Some(Ring {
            left,
            size,
            radius: (self.radius.clamp(0.0, 32.0) * scale).min(size.X.min(size.Y) / 2.0),
            stroke,
            // Windows chooses the blur kernel. Mix it with the clear window.
            opacity: (self.blur / 48.0).min(1.0).sqrt(),
        })
    }
}

thread_local! {
    // A DispatcherQueue belongs to the UI thread. Don't tear down WebView2's
    // queue or create a new one on every toggle.
    static QUEUE: RefCell<Option<DispatcherQueueController>> = const { RefCell::new(None) };
    static LAYER: RefCell<Option<FrameLayer>> = const { RefCell::new(None) };
}

struct FrameLayer {
    hwnd: HWND,
    target: DesktopWindowTarget,
    visual: ContainerVisual,
    edges: [SpriteVisual; 4],
    geometry: CompositionRoundedRectangleGeometry,
}

fn set_host_backdrop(hwnd: HWND, enabled: bool) -> WinResult<()> {
    let value = BOOL::from(enabled);
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_HOSTBACKDROPBRUSH,
            std::ptr::from_ref(&value).cast(),
            std::mem::size_of::<BOOL>() as u32,
        )
    }
}

impl FrameLayer {
    fn create(hwnd: HWND) -> WinResult<Option<Self>> {
        if DispatcherQueue::GetForCurrentThread().is_err() {
            let controller = unsafe {
                CreateDispatcherQueueController(DispatcherQueueOptions {
                    dwSize: std::mem::size_of::<DispatcherQueueOptions>() as u32,
                    threadType: DQTYPE_THREAD_CURRENT,
                    apartmentType: DQTAT_COM_NONE,
                })?
            };
            QUEUE.with(|queue| queue.replace(Some(controller)));
        }
        if !windows::UI::ViewManagement::UISettings::new()?.AdvancedEffectsEnabled()? {
            return Ok(None);
        }
        let factory = factory::<CompositionCapabilities, ICompositionCapabilitiesInteropFactory>()?;
        if !unsafe { factory.GetForWindow(hwnd)? }.AreEffectsSupported()? {
            return Ok(None);
        }
        let compositor = Compositor::new()?;
        let interop: ICompositorDesktopInterop = compositor.cast()?;
        let target = unsafe { interop.CreateDesktopWindowTarget(hwnd, false)? };
        let visual = compositor.CreateContainerVisual()?;
        let geometry = compositor.CreateRoundedRectangleGeometry()?;
        visual.SetClip(&compositor.CreateGeometricClipWithGeometry(&geometry)?)?;
        let edges = [
            compositor.CreateSpriteVisual()?,
            compositor.CreateSpriteVisual()?,
            compositor.CreateSpriteVisual()?,
            compositor.CreateSpriteVisual()?,
        ];
        let layer = Self {
            hwnd,
            target,
            visual,
            edges,
            geometry,
        };
        set_host_backdrop(hwnd, true)?;
        // HostBackdropBrush is valid on a SpriteVisual, but not as a shape stroke.
        let brush = compositor.CreateHostBackdropBrush()?;
        let children = layer.visual.Children()?;
        for edge in &layer.edges {
            edge.SetBrush(&brush)?;
            children.InsertAtTop(edge)?;
        }
        layer.target.SetRoot(&layer.visual)?;
        Ok(Some(layer))
    }

    fn update(&self, ring: Ring) -> WinResult<()> {
        self.visual.SetSize(ring.size)?;
        self.visual.SetOffset(Vector3 {
            X: ring.left,
            Y: 0.0,
            Z: 0.0,
        })?;
        self.geometry.SetSize(ring.size)?;
        self.geometry.SetCornerRadius(Vector2 {
            X: ring.radius,
            Y: ring.radius,
        })?;
        for (edge, (x, y, w, h)) in self.edges.iter().zip(ring.edges()) {
            edge.SetOffset(Vector3 { X: x, Y: y, Z: 0.0 })?;
            edge.SetSize(Vector2 { X: w, Y: h })?;
            edge.SetOpacity(ring.opacity)?;
        }
        Ok(())
    }
}

impl Ring {
    fn edges(&self) -> [(f32, f32, f32, f32); 4] {
        let (w, h, t) = (self.size.X, self.size.Y, self.stroke);
        [
            (0.0, 0.0, w, t),
            (0.0, h - t, w, t),
            (0.0, t, t, h - 2.0 * t),
            (w - t, t, t, h - 2.0 * t),
        ]
    }
}

impl Drop for FrameLayer {
    fn drop(&mut self) {
        let _ = self.target.SetRoot(None::<&Visual>);
        let _ = self.target.Close();
        let _ = set_host_backdrop(self.hwnd, false);
    }
}

pub fn clear() {
    LAYER.with(|layer| layer.replace(None));
}

pub fn shutdown() {
    clear();
    if let Some(queue) = QUEUE.with_borrow_mut(Option::take) {
        let _ = queue.ShutdownQueueAsync();
    }
}

pub fn sync(window: &WebviewWindow, frame: Option<WindowFrame>) -> Result<bool, String> {
    let ring = frame.and_then(|frame| {
        let size = window.inner_size().ok()?;
        let opaque = window
            .state::<NativeRenderingState>()
            .active
            .load(Ordering::Acquire);
        frame.ring(size.width, size.height, opaque)
    });
    let Some(ring) = ring else {
        clear();
        return Ok(false);
    };
    let hwnd = HWND(
        window
            .hwnd()
            .map_err(|err| {
                clear();
                err.to_string()
            })?
            .0,
    );
    LAYER
        .with_borrow_mut(|slot| -> WinResult<bool> {
            if slot.is_none() {
                *slot = FrameLayer::create(hwnd)?;
            }
            let Some(layer) = slot else { return Ok(false) };
            layer.update(ring)?;
            Ok(true)
        })
        .map_err(|err| {
            clear();
            format!("Windows 玻璃外框不可用，保留网页材质：{err}")
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> WindowFrame {
        WindowFrame {
            width: 5.0,
            radius: 16.0,
            left: 30.0,
            blur: 12.0,
            scale: 1.5,
        }
    }

    #[test]
    fn physical_ring_tracks_the_shell_and_keeps_the_gutter_clear() {
        let ring = request().ring(1800, 1200, false).unwrap();
        assert_eq!(ring.stroke, 7.5);
        assert_eq!(ring.left, 45.0);
        assert_eq!(ring.size.X, 1755.0);
        assert_eq!(ring.radius, 24.0);
        let [top, bottom, left, right] = ring.edges();
        assert_eq!(top, (0.0, 0.0, 1755.0, 7.5));
        assert_eq!(bottom, (0.0, 1192.5, 1755.0, 7.5));
        assert_eq!(left, (0.0, 7.5, 7.5, 1185.0));
        assert_eq!(right, (1747.5, 7.5, 7.5, 1185.0));
    }

    #[test]
    fn opaque_clear_minimized_and_invalid_frames_detach() {
        assert!(request().ring(1200, 800, true).is_none());
        assert!(request().ring(0, 0, false).is_none());
        for frame in [
            WindowFrame {
                blur: 0.0,
                ..request()
            },
            WindowFrame {
                scale: f32::NAN,
                ..request()
            },
            WindowFrame {
                width: -1.0,
                ..request()
            },
        ] {
            assert!(frame.ring(1200, 800, false).is_none());
        }
    }

    #[test]
    fn narrow_radius_and_maximum_blur_remain_bounded() {
        let frame = WindowFrame {
            radius: 0.0,
            width: 16.0,
            blur: 48.0,
            left: 0.0,
            ..request()
        };
        let ring = frame.ring(1200, 800, false).unwrap();
        assert_eq!(ring.radius, 0.0);
        assert_eq!(ring.opacity, 1.0);
        assert_eq!(ring.left, 0.0);
    }
}
