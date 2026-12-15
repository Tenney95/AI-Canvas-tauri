//! Session-only Windows frame. Four outward-facing strips enter a private D3D11
//! pipeline. Neither the captured textures nor the composited surface cross IPC.
use super::Ring;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{Emitter, WebviewWindow};
use windows::{
    core::{s, Interface, Result, PCSTR},
    Foundation::Size,
    Graphics::DirectX::{DirectXAlphaMode, DirectXPixelFormat},
    Win32::{
        Foundation::{E_FAIL, HMODULE, HWND, POINT, RECT, SIZE},
        Graphics::{
            Direct3D::{
                Fxc::D3DCompile, ID3DBlob, D3D_DRIVER_TYPE_HARDWARE,
                D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST,
            },
            Direct3D11::*,
            Dxgi::{
                Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC},
                IDXGISurface,
            },
        },
        System::WinRT::{
            Composition::{ICompositionDrawingSurfaceInterop, ICompositorInterop},
            RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
        },
        UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindowVisible, IsZoomed},
    },
    UI::Composition::{
        CompositionDrawingSurface, CompositionGraphicsDevice, Compositor, SpriteVisual,
    },
};

pub(super) struct Lens {
    updates: mpsc::Sender<Ring>,
    stopped: Arc<AtomicBool>,
    worker: thread::Thread,
}

impl Lens {
    pub(super) fn new(
        compositor: &Compositor,
        edges: &[SpriteVisual; 4],
        hwnd: HWND,
        window: WebviewWindow,
    ) -> Result<Self> {
        let gpu = Pipeline::new(compositor)?;
        let mut surfaces = Vec::with_capacity(4);
        for edge in edges {
            let surface = gpu.graphics.CreateDrawingSurface(
                Size {
                    Width: 1.0,
                    Height: 1.0,
                },
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                DirectXAlphaMode::Premultiplied,
            )?;
            edge.SetBrush(&compositor.CreateSurfaceBrushWithSurface(&surface)?)?;
            surfaces.push(surface);
        }
        let (updates, receiver) = mpsc::channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let cancel = stopped.clone();
        let handle = hwnd.0 as isize;
        let worker = thread::Builder::new()
            .name("window-frame".to_owned())
            .spawn(move || {
                let initialized = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
                let result = initialized.and_then(|()| {
                    let result = run(gpu, surfaces, HWND(handle as _), receiver, &cancel);
                    unsafe { RoUninitialize() };
                    result
                });
                if let Err(error) = result {
                    #[cfg(debug_assertions)]
                    eprintln!("window-frame: unavailable {:?}", error.code());
                    if !cancel.load(Ordering::Acquire) {
                        let target = window.clone();
                        let _ = window.run_on_main_thread(move || {
                            if !cancel.load(Ordering::Acquire) {
                                let _ = target.emit_to("main", "window-frame-unavailable", ());
                            }
                        });
                    }
                }
            })
            .map_err(|_| E_FAIL)?;
        Ok(Self {
            updates,
            stopped,
            worker: worker.thread().clone(),
        })
    }

    pub(super) fn update(&self, ring: Ring) -> Result<()> {
        self.updates.send(ring).map_err(|_| E_FAIL.into())
    }
}

impl Drop for Lens {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        // WUC and COM may need the UI message pump to release their objects.
        // Detach the visual immediately, never block that pump on the worker.
        self.worker.unpark();
    }
}

fn visible_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() || IsZoomed(hwnd).as_bool()
        {
            return None;
        }
        GetWindowRect(hwnd, &mut rect).ok()?;
    }
    (rect.right > rect.left && rect.bottom > rect.top).then_some(rect)
}

// Source bounds are derived from the native HWND, never arbitrary coordinates from JS.
// Pad for the maximum Snell displacement with a small halo for texture filtering.
fn strips(rect: RECT, pad: i32) -> [RECT; 4] {
    let RECT {
        left: l,
        top: t,
        right: r,
        bottom: b,
    } = rect;
    [
        RECT {
            left: l - pad,
            top: t - pad,
            right: r + pad,
            bottom: t,
        },
        RECT {
            left: l - pad,
            top: b,
            right: r + pad,
            bottom: b + pad,
        },
        RECT {
            left: l - pad,
            top: t,
            right: l,
            bottom: b,
        },
        RECT {
            left: r,
            top: t,
            right: r + pad,
            bottom: b,
        },
    ]
}

fn run(
    gpu: Pipeline,
    surfaces: Vec<CompositionDrawingSurface>,
    hwnd: HWND,
    receiver: mpsc::Receiver<Ring>,
    stop: &AtomicBool,
) -> Result<()> {
    let mut ring = loop {
        match receiver.recv_timeout(Duration::from_millis(25)) {
            Ok(ring) => break ring,
            Err(RecvTimeoutError::Timeout) if !stop.load(Ordering::Acquire) => continue,
            _ => return Ok(()),
        }
    };
    let mut inputs: Vec<Input> = Vec::new();
    let mut sizes = [(1, 1); 4];
    let mut last_dims = (0, 0, 0);
    let mut last_rect = None;
    #[cfg(debug_assertions)]
    let mut first_frame = true;
    while !stop.load(Ordering::Acquire) {
        let start = Instant::now();
        if let Some(newest) = receiver.try_iter().last() {
            ring = newest;
        }
        let Some(rect) = visible_rect(hwnd) else {
            inputs.clear();
            thread::park_timeout(Duration::from_millis(100));
            continue;
        };
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        // Don't stretch stale geometry while Windows is still resizing the WebView.
        if (w as f32 - ring.size.X - ring.left).abs() > 2.0 || (h as f32 - ring.size.Y).abs() > 2.0
        {
            thread::park_timeout(Duration::from_millis(16));
            continue;
        }
        let pad = (ring.stroke * 4.5 * ring.strength + 3.0)
            .ceil()
            .clamp(4.0, 192.0) as i32;
        let bands = strips(rect, pad);
        if inputs.is_empty() || last_dims != (w, h, pad) {
            inputs = bands
                .iter()
                .map(|b| {
                    Input::new(
                        &gpu.device,
                        (b.right - b.left) as u32,
                        (b.bottom - b.top) as u32,
                    )
                })
                .collect::<Result<_>>()?;
            last_dims = (w, h, pad);
        }
        for (input, band) in inputs.iter_mut().zip(bands) {
            if stop.load(Ordering::Acquire) {
                return Ok(());
            }
            input.update(&gpu.ctx, band.left, band.top)?;
        }
        if !stop.load(Ordering::Acquire) && visible_rect(hwnd) == Some(rect) {
            let views: Vec<_> = inputs.iter().map(|i| Some(i.view.clone())).collect();
            unsafe { gpu.ctx.PSSetShaderResources(0, Some(&views)) };
            for ((edge, surface), size) in ring.edges().into_iter().zip(&surfaces).zip(&mut sizes) {
                if stop.load(Ordering::Acquire) {
                    return Ok(());
                }
                gpu.paint(surface, edge, ring, pad as f32, size)?;
            }
            #[cfg(debug_assertions)]
            if first_frame {
                first_frame = false;
                eprintln!("window-frame: four surfaces drawn");
            }
            unsafe {
                gpu.ctx
                    .PSSetShaderResources(0, Some(&[None, None, None, None]))
            };
        }
        // Faster while moving, lower readback frequency while the window is stationary.
        let interval = if last_rect == Some(rect) { 50 } else { 16 };
        last_rect = Some(rect);
        thread::park_timeout(Duration::from_millis(interval).saturating_sub(start.elapsed()));
    }
    Ok(())
}

struct Input {
    strip: sampler::Strip,
    texture: ID3D11Texture2D,
    view: ID3D11ShaderResourceView,
    pitch: u32,
}

impl Input {
    fn new(device: &ID3D11Device, width: u32, height: u32) -> Result<Self> {
        let strip = sampler::Strip::new(width, height)?;
        let mut texture = None;
        let mut view = None;
        unsafe {
            device.CreateTexture2D(
                &D3D11_TEXTURE2D_DESC {
                    Width: width,
                    Height: height,
                    MipLevels: 1,
                    ArraySize: 1,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
                    ..Default::default()
                },
                None,
                Some(&mut texture),
            )?;
            let texture = texture.ok_or(E_FAIL)?;
            device.CreateShaderResourceView(&texture, None, Some(&mut view))?;
            Ok(Self {
                strip,
                texture,
                view: view.ok_or(E_FAIL)?,
                pitch: width * 4,
            })
        }
    }

    fn update(&mut self, ctx: &ID3D11DeviceContext, x: i32, y: i32) -> Result<()> {
        let pixels = self.strip.grab(x, y)?;
        unsafe {
            ctx.UpdateSubresource(
                &self.texture,
                0,
                None,
                pixels.as_ptr().cast(),
                self.pitch,
                0,
            )
        };
        Ok(())
    }
}

struct Pipeline {
    device: ID3D11Device,
    ctx: ID3D11DeviceContext,
    graphics: CompositionGraphicsDevice,
    uniforms: ID3D11Buffer,
}

fn compile(entry: PCSTR, target: PCSTR) -> Result<ID3DBlob> {
    let mut code = None;
    unsafe {
        D3DCompile(
            SHADER.as_ptr().cast(),
            SHADER.len(),
            None,
            None,
            None,
            entry,
            target,
            0,
            0,
            &mut code,
            None,
        )?;
    }
    code.ok_or_else(|| E_FAIL.into())
}

impl Pipeline {
    fn new(compositor: &Compositor) -> Result<Self> {
        let mut device = None;
        let mut ctx = None;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut ctx),
            )?;
            let device = device.ok_or(E_FAIL)?;
            let ctx = ctx.ok_or(E_FAIL)?;
            // Composition can touch the same immediate context from its own thread.
            let threading: ID3D11Multithread = ctx.cast()?;
            let _ = threading.SetMultithreadProtected(true);
            let graphics = compositor
                .cast::<ICompositorInterop>()?
                .CreateGraphicsDevice(&device)?;
            let mut uniforms = None;
            device.CreateBuffer(
                &D3D11_BUFFER_DESC {
                    ByteWidth: 48,
                    BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
                    ..Default::default()
                },
                None,
                Some(&mut uniforms),
            )?;
            ctx.PSSetConstantBuffers(0, Some(&[uniforms.clone()]));
            let vertex = compile(s!("vs"), s!("vs_4_0"))?;
            let pixel = compile(s!("ps"), s!("ps_4_0"))?;
            let mut vs = None;
            let mut ps = None;
            device.CreateVertexShader(
                std::slice::from_raw_parts(
                    vertex.GetBufferPointer().cast(),
                    vertex.GetBufferSize(),
                ),
                None,
                Some(&mut vs),
            )?;
            device.CreatePixelShader(
                std::slice::from_raw_parts(pixel.GetBufferPointer().cast(), pixel.GetBufferSize()),
                None,
                Some(&mut ps),
            )?;
            ctx.VSSetShader(&vs.ok_or(E_FAIL)?, None);
            ctx.PSSetShader(&ps.ok_or(E_FAIL)?, None);
            ctx.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            let mut sampler = None;
            device.CreateSamplerState(
                &D3D11_SAMPLER_DESC {
                    Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
                    AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
                    AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
                    AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                    ComparisonFunc: D3D11_COMPARISON_NEVER,
                    MaxAnisotropy: 1,
                    ..Default::default()
                },
                Some(&mut sampler),
            )?;
            ctx.PSSetSamplers(0, Some(&[sampler]));
            Ok(Self {
                device,
                ctx,
                graphics,
                uniforms: uniforms.ok_or(E_FAIL)?,
            })
        }
    }

    fn paint(
        &self,
        surface: &CompositionDrawingSurface,
        edge: (f32, f32, f32, f32),
        ring: Ring,
        pad: f32,
        size: &mut (i32, i32),
    ) -> Result<()> {
        let (x, y, w, h) = edge;
        let dims = (w.ceil().max(1.0) as i32, h.ceil().max(1.0) as i32);
        let draw: ICompositionDrawingSurfaceInterop = surface.cast()?;
        unsafe {
            if dims != *size {
                draw.Resize(SIZE {
                    cx: dims.0,
                    cy: dims.1,
                })?;
                *size = dims;
            }
            let mut offset = POINT::default();
            let target: IDXGISurface = draw.BeginDraw(None, &mut offset)?;
            let painted = (|| -> Result<()> {
                let texture: ID3D11Texture2D = target.cast()?;
                let mut view = None;
                self.device
                    .CreateRenderTargetView(&texture, None, Some(&mut view))?;
                let values = [
                    ring.size.X,
                    ring.size.Y,
                    ring.radius,
                    ring.stroke,
                    x - offset.x as f32,
                    y - offset.y as f32,
                    pad,
                    ring.strength,
                    ring.left,
                    ring.opacity,
                    0.0,
                    0.0,
                ];
                self.ctx
                    .UpdateSubresource(&self.uniforms, 0, None, values.as_ptr().cast(), 0, 0);
                self.ctx.RSSetViewports(Some(&[D3D11_VIEWPORT {
                    TopLeftX: offset.x as f32,
                    TopLeftY: offset.y as f32,
                    Width: dims.0 as f32,
                    Height: dims.1 as f32,
                    MaxDepth: 1.0,
                    ..Default::default()
                }]));
                self.ctx.OMSetRenderTargets(Some(&[view]), None);
                self.ctx.Draw(3, 0);
                self.ctx.OMSetRenderTargets(None, None);
                Ok(())
            })();
            drop(target);
            draw.EndDraw()?;
            painted
        }
    }
}

// Refract towards the outward normal of a rounded rectangle. The four BGRA
// inputs are disjoint and contain no pixels under the opaque window itself.
const SHADER: &str = r#"
cbuffer Frame : register(b0) {
    float2 size; float radius; float stroke;
    float2 origin; float pad; float power;
    float gutter; float frost; float2 unused;
};
Texture2D north : register(t0);
Texture2D south : register(t1);
Texture2D west : register(t2);
Texture2D east : register(t3);
SamplerState linearClamp : register(s0);

float4 vs(uint i: SV_VertexID) : SV_Position {
    return float4(i==1 ? 3.0 : -1.0, i==2 ? -3.0 : 1.0, 0, 1);
}
float4 lookup(float2 p) {
    float2 capSize=float2(size.x+gutter+pad*2,pad);
    if(p.y<0) return north.SampleLevel(linearClamp,(p+float2(pad+gutter,pad))/capSize,0);
    if(p.y>=size.y) return south.SampleLevel(linearClamp,(p+float2(pad+gutter,-size.y))/capSize,0);
    float2 sideSize=float2(pad,size.y);
    if(p.x<0) return west.SampleLevel(linearClamp,(p+float2(pad,0))/sideSize,0);
    return east.SampleLevel(linearClamp,(p-float2(size.x,0))/sideSize,0);
}
float4 ps(float4 pos: SV_Position) : SV_Target {
    float2 p=pos.xy+origin;
    float2 d=p-size*0.5;
    float2 q=abs(d)-size*0.5+radius;
    float2 corner=max(q,0.0);
    float len=length(corner);
    float depth=radius-len-min(0.0,max(q.x,q.y));
    if(depth<0 || depth>stroke) return 0;
    float2 n=sign(d)*(len>0 ? corner/max(len,0.0001) :
        (q.x>=q.y ? float2(1,0) : float2(0,1)));
    float t=saturate(depth/stroke);
    float sinI=0.945*pow(t,1.55);
    float bend=tan(asin(sinI)-asin(sinI/1.46))*(5.1*stroke+1.0)
             *(0.82+0.18*sqrt(saturate(4*t*(1-t))))*power;
    float2 boundary=(size*0.5-abs(d))/max(abs(n),0.0001);
    float2 uv=p+n*(min(boundary.x,boundary.y)+max(bend,0.5));
    float4 tex=lookup(uv);
    if(frost>0) {
        float2 tangent=float2(n.y,-n.x)*(0.8+frost*3);
        tex=lerp(tex, (lookup(uv+tangent)+lookup(uv-tangent))*0.5,frost*0.72);
    }
    float alpha=saturate(tex.a)*saturate(power*3.8)*smoothstep(0,0.16,t);
    float key=dot(n,float2(-0.52,-0.854));
    float shine=0.04+0.28*saturate(key)*exp(-depth*1.8)
                +0.16*saturate(-key)*exp(-(stroke-depth)*2.5);
    float gain=1-0.15*exp(-((t-0.8)*(t-0.8))/0.028);
    return float4(lerp(tex.rgb*gain,1.0,shine)*alpha,alpha);
}
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exterior_regions_never_include_the_window() {
        for x in [-1920, 0, 1440] {
            let window = RECT {
                left: x,
                top: -20,
                right: x + 1500,
                bottom: 750,
            };
            for band in strips(window, 80) {
                assert!(
                    band.right <= window.left
                        || band.left >= window.right
                        || band.top >= window.bottom
                        || band.bottom <= window.top
                );
                assert_eq!((band.right - band.left).min(band.bottom - band.top), 80);
            }
        }
    }

    #[test]
    fn frame_shaders_compile_on_windows() {
        compile(s!("vs"), s!("vs_4_0")).unwrap();
        compile(s!("ps"), s!("ps_4_0")).unwrap();
    }
}

mod sampler {
    use std::{mem::size_of, ptr, slice};
    use windows::{
        core::Result,
        Win32::{
            Foundation::{BOOL, E_FAIL, E_INVALIDARG, HANDLE, HWND, LPARAM, RECT},
            Graphics::Gdi::{
                BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject,
                EnumDisplayMonitors, GdiFlush, GetDC, ReleaseDC, SelectObject, BITMAPINFO,
                BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ, HMONITOR,
                NOMIRRORBITMAP, SRCCOPY,
            },
        },
    };

    fn clip(strip: RECT, display: RECT) -> Option<RECT> {
        let r = RECT {
            left: strip.left.max(display.left),
            top: strip.top.max(display.top),
            right: strip.right.min(display.right),
            bottom: strip.bottom.min(display.bottom),
        };
        (r.left < r.right && r.top < r.bottom).then_some(r)
    }

    unsafe extern "system" fn collect(_: HMONITOR, _: HDC, rect: *mut RECT, data: LPARAM) -> BOOL {
        // EnumDisplayMonitors invokes the callback synchronously on this thread.
        let monitors = unsafe { &mut *(data.0 as *mut Vec<RECT>) };
        if rect.is_null() || monitors.try_reserve(1).is_err() {
            return BOOL(0);
        }
        monitors.push(unsafe { *rect });
        BOOL(1)
    }

    struct Screen(HDC);
    impl Drop for Screen {
        fn drop(&mut self) {
            unsafe {
                let _ = ReleaseDC(HWND::default(), self.0);
            }
        }
    }

    /// Owned by one sampling thread. The caller supplies a strip outside the main HWND.
    pub(super) struct Strip {
        dc: HDC,
        bitmap: HBITMAP,
        original: HGDIOBJ,
        bits: *mut u8,
        width: i32,
        height: i32,
        len: usize,
        monitors: Vec<RECT>,
    }

    impl Strip {
        pub(super) fn new(width: u32, height: u32) -> Result<Self> {
            if width == 0 || height == 0 || width.min(height) > 512 || width.max(height) > 32768 {
                return Err(E_INVALIDARG.into());
            }
            let dc = unsafe { CreateCompatibleDC(HDC::default()) };
            if dc.is_invalid() {
                return Err(E_FAIL.into());
            }
            let mut strip = Self {
                dc,
                bitmap: HBITMAP::default(),
                original: HGDIOBJ::default(),
                bits: ptr::null_mut(),
                width: width as i32,
                height: height as i32,
                len: (width * height * 4) as usize,
                monitors: Vec::new(),
            };
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: strip.width,
                    biHeight: -strip.height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = ptr::null_mut();
            unsafe {
                strip.bitmap =
                    CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, HANDLE::default(), 0)?;
                strip.bits = bits.cast();
                strip.original = SelectObject(dc, strip.bitmap);
            }
            if strip.bits.is_null() || strip.original.is_invalid() {
                return Err(E_FAIL.into());
            }
            Ok(strip)
        }

        /// Physical desktop coordinates, including negative monitor origins. Never
        /// read outside the requested band, even when a monitor straddles it.
        pub(super) fn grab(&mut self, x: i32, y: i32) -> Result<&[u8]> {
            let band = RECT {
                left: x,
                top: y,
                right: x.checked_add(self.width).ok_or(E_INVALIDARG)?,
                bottom: y.checked_add(self.height).ok_or(E_INVALIDARG)?,
            };
            // BI_RGB 32bpp rows are already DWORD aligned. Clear last frame and gaps.
            unsafe { self.bits.write_bytes(0, self.len) };
            self.monitors.clear();
            unsafe {
                EnumDisplayMonitors(
                    HDC::default(),
                    Some(&band),
                    Some(collect),
                    LPARAM(ptr::addr_of_mut!(self.monitors) as isize),
                )
                .ok()?;
            }
            self.monitors.retain_mut(|monitor| {
                if let Some(area) = clip(band, *monitor) {
                    *monitor = area;
                    true
                } else {
                    false
                }
            });
            if !self.monitors.is_empty() {
                let dc = unsafe { GetDC(HWND::default()) };
                if dc.is_invalid() {
                    return Err(E_FAIL.into());
                }
                let screen = Screen(dc);
                let copied = self.monitors.iter().try_for_each(|r| unsafe {
                    BitBlt(
                        self.dc,
                        r.left - x,
                        r.top - y,
                        r.right - r.left,
                        r.bottom - r.top,
                        screen.0,
                        r.left,
                        r.top,
                        SRCCOPY | NOMIRRORBITMAP,
                    )
                });
                // Complete even a partially successful batch before CPU access or cleanup.
                unsafe { GdiFlush().ok()? };
                copied?;
            }
            // The DIB remains selected until Drop. The exclusive borrow excludes
            // another grab while the returned read-only pixels are in use.
            let pixels = unsafe { slice::from_raw_parts_mut(self.bits, self.len) };
            let stride = self.width as usize * 4;
            for r in &self.monitors {
                let left = (r.left - x) as usize * 4;
                let right = (r.right - x) as usize * 4;
                for row in r.top - y..r.bottom - y {
                    let offset = row as usize * stride;
                    for alpha in pixels[offset + left + 3..offset + right]
                        .iter_mut()
                        .step_by(4)
                    {
                        *alpha = 255;
                    }
                }
            }
            Ok(pixels)
        }
    }

    impl Drop for Strip {
        fn drop(&mut self) {
            unsafe {
                if !self.bits.is_null() {
                    self.bits.write_bytes(0, self.len);
                }
                if !self.original.is_invalid() {
                    let _ = SelectObject(self.dc, self.original);
                }
                let _ = DeleteDC(self.dc);
                if !self.bitmap.is_invalid() {
                    let _ = DeleteObject(self.bitmap);
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
            RECT {
                left,
                top,
                right,
                bottom,
            }
        }

        #[test]
        fn monitors_with_negative_origins_and_a_gap_only_cover_the_intersections() {
            let band = rect(-50, -4, 50, 6);
            let left = rect(-1920, -1080, -8, 0);
            let right = rect(0, 0, 1920, 1080);
            assert_eq!(clip(band, left), Some(rect(-50, -4, -8, 0)));
            assert_eq!(clip(band, right), Some(rect(0, 0, 50, 6)));
            assert_eq!(clip(rect(-8, 0, 0, 6), left), None);
            assert_eq!(clip(rect(-8, 0, 0, 6), right), None);
        }

        #[test]
        fn clip_never_expands_a_single_pixel_strip_or_wraps_at_screen_edge() {
            let display = rect(0, 0, 1920, 1080);
            assert_eq!(
                clip(rect(1919, 80, 1920, 1081), display),
                Some(rect(1919, 80, 1920, 1080))
            );
            assert_eq!(clip(rect(1920, 80, 1921, 900), display), None);
            assert_eq!(clip(rect(0, 1080, 1920, 1081), display), None);
        }
    }
}
