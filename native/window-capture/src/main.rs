#![cfg_attr(windows, windows_subsystem = "console")]

#[cfg(windows)]
mod elements;

#[cfg(windows)]
use std::{
    error::Error,
    io::{self, Write},
};
#[cfg(windows)]
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
#[cfg(windows)]
use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
};
#[cfg(windows)]
use windows_capture::{
    capture::{Context, GraphicsCaptureApiHandler},
    frame::Frame,
    graphics_capture_api::{GraphicsCaptureApi, InternalCaptureControl},
    settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    },
    window::Window,
};

#[cfg(windows)]
type CaptureError = Box<dyn Error + Send + Sync>;

#[cfg(windows)]
struct Capture {
    window: Window,
    owner_pid: u32,
    hwnd: usize,
}

#[cfg(windows)]
impl Capture {
    fn verify_owner(&self) -> Result<(), CaptureError> {
        if self.window.process_id()? != self.owner_pid {
            return Err(
                io::Error::new(io::ErrorKind::PermissionDenied, "window changed owner").into(),
            );
        }
        Ok(())
    }

    fn frame_bounds(&self) -> RECT {
        let mut rect = RECT::default();
        let result = unsafe {
            DwmGetWindowAttribute(
                HWND(self.hwnd as *mut _),
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut rect as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            )
        };
        if result.is_err() {
            RECT::default()
        } else {
            rect
        }
    }
}

#[cfg(windows)]
impl GraphicsCaptureApiHandler for Capture {
    type Flags = Self;
    type Error = CaptureError;

    fn new(context: Context<Self::Flags>) -> Result<Self, Self::Error> {
        context.flags.verify_owner()?;
        Ok(context.flags)
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame<'_>,
        control: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        self.verify_owner()?;
        let buffer = frame.buffer()?;
        let mut unpadded = Vec::new();
        let rect = self.frame_bounds();
        let mut output = io::stdout().lock();
        // The private pipe carries four physical screen coordinates before the PNG.
        for edge in [rect.left, rect.top, rect.right, rect.bottom] {
            output.write_all(&edge.to_le_bytes())?;
        }
        let mut encoder = png::Encoder::new(output, buffer.width(), buffer.height());
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut png = encoder.write_header()?;
        png.write_image_data(buffer.as_nopadding_buffer(&mut unpadded))?;
        png.finish()?;
        control.stop();
        Ok(())
    }
}

#[cfg(windows)]
fn run() -> Result<(), CaptureError> {
    let mut arguments = std::env::args().skip(1);
    let target = arguments.next().ok_or("missing capture target")?;
    if target == "--check-support" && arguments.len() == 0 {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
        let supported =
            GraphicsCaptureApi::is_secondary_windows_supported().and_then(|secondary| {
                if secondary {
                    GraphicsCaptureApi::is_cursor_settings_supported()
                } else {
                    Ok(false)
                }
            });
        unsafe { RoUninitialize() };
        println!(
            "{}",
            if supported? {
                "supported"
            } else {
                "unsupported"
            }
        );
        return Ok(());
    }
    let hwnd = target.parse::<usize>()?;
    let owner_pid = arguments
        .next()
        .ok_or("missing window owner")?
        .parse::<u32>()?;
    let operation = arguments.next();
    if hwnd == 0 || owner_pid == 0 {
        return Err("invalid window target".into());
    }
    let window = Window::from_raw_hwnd(hwnd as *mut std::ffi::c_void);
    let target = Capture {
        window,
        owner_pid,
        hwnd,
    };
    target.verify_owner()?;
    match operation.as_deref() {
        Some("--elements") => {
            let marker = arguments.next().ok_or("missing control marker")?;
            if marker.is_empty() || marker.len() > 64 || arguments.next().is_some() {
                return Err("invalid control marker".into());
            }
            let snapshot = elements::read(hwnd, &marker, || target.verify_owner())?;
            target.verify_owner()?;
            serde_json::to_writer(io::stdout().lock(), &snapshot)?;
            return Ok(());
        }
        None => (),
        Some(_) => return Err("invalid observation operation".into()),
    }
    Capture::start(Settings::new(
        window,
        CursorCaptureSettings::WithoutCursor,
        DrawBorderSettings::Default,
        SecondaryWindowSettings::Exclude,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        ColorFormat::Rgba8,
        target,
    ))
    .map_err(|error| io::Error::other(format!("{error:?}")))?;
    Ok(())
}

#[cfg(windows)]
fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("Windows Graphics Capture requires Windows.");
    std::process::exit(1);
}
