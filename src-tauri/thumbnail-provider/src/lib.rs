#![cfg(windows)]

use std::{
    ffi::c_void,
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use pickframe_core::embedded_raw_thumbnail;
use windows::{
    Win32::{
        Foundation::{
            CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_FAIL, E_INVALIDARG, E_POINTER,
            S_FALSE, S_OK,
        },
        Graphics::Gdi::{
            BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateDIBSection, DIB_RGB_COLORS, DeleteObject,
            HBITMAP,
        },
        System::Com::{IClassFactory, IClassFactory_Impl, IStream, STREAM_SEEK_SET},
        UI::Shell::{
            IThumbnailProvider, IThumbnailProvider_Impl,
            PropertiesSystem::{IInitializeWithStream, IInitializeWithStream_Impl},
            WTS_ALPHATYPE, WTSAT_RGB,
        },
    },
    core::{BOOL, Error, GUID, HRESULT, IUnknown, Interface, Ref, Result, implement},
};

const PROVIDER: GUID = GUID::from_u128(0xa0262338_b8d9_4f45_a008_fe3f3af38350);
const MAX_RAW_BYTES: usize = 192 * 1024 * 1024;
static OBJECTS: AtomicUsize = AtomicUsize::new(0);
static LOCKS: AtomicUsize = AtomicUsize::new(0);

struct ModuleRef;

impl ModuleRef {
    fn new() -> Self {
        OBJECTS.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for ModuleRef {
    fn drop(&mut self) {
        OBJECTS.fetch_sub(1, Ordering::SeqCst);
    }
}

#[implement(IClassFactory)]
struct Factory {
    _module: ModuleRef,
}

impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(
        &self,
        outer: Ref<IUnknown>,
        iid: *const GUID,
        output: *mut *mut c_void,
    ) -> Result<()> {
        if output.is_null() || iid.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe { output.write(std::ptr::null_mut()) };
        if outer.as_ref().is_some() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let object: IThumbnailProvider = Thumbnail {
            _module: ModuleRef::new(),
            stream: Mutex::new(None),
        }
        .into();
        unsafe { object.query(iid, output).ok() }
    }

    fn LockServer(&self, lock: BOOL) -> Result<()> {
        if lock.as_bool() {
            LOCKS.fetch_add(1, Ordering::SeqCst);
        } else {
            LOCKS
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |count| {
                    count.checked_sub(1)
                })
                .map_err(|_| Error::from(E_FAIL))?;
        }
        Ok(())
    }
}

#[implement(IInitializeWithStream, IThumbnailProvider)]
struct Thumbnail {
    _module: ModuleRef,
    stream: Mutex<Option<IStream>>,
}

impl IInitializeWithStream_Impl for Thumbnail_Impl {
    fn Initialize(&self, stream: Ref<IStream>, _mode: u32) -> Result<()> {
        let stream = stream.cloned().ok_or_else(|| Error::from(E_POINTER))?;
        let mut stored = self.stream.lock().map_err(|_| Error::from(E_FAIL))?;
        if stored.is_some() {
            return Err(E_FAIL.into());
        }
        *stored = Some(stream);
        Ok(())
    }
}

impl IThumbnailProvider_Impl for Thumbnail_Impl {
    fn GetThumbnail(
        &self,
        edge: u32,
        output: *mut HBITMAP,
        alpha: *mut WTS_ALPHATYPE,
    ) -> Result<()> {
        if output.is_null() || alpha.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe { output.write(HBITMAP::default()) };
        if edge == 0 {
            return Err(E_INVALIDARG.into());
        }

        let bytes = {
            let stream = self.stream.lock().map_err(|_| Error::from(E_FAIL))?;
            read_stream(stream.as_ref().ok_or_else(|| Error::from(E_FAIL))?)?
        };
        let image = embedded_raw_thumbnail(bytes, edge).map_err(|_| Error::from(E_FAIL))?;
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: image.width() as i32,
                biHeight: -(image.height() as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0)? };
        if bits.is_null() || image.as_raw().is_empty() {
            let _ = unsafe { DeleteObject(bitmap.into()) };
            return Err(E_FAIL.into());
        }
        // A 32-bit top-down DIB uses BGRA byte order. The shell owns the returned HBITMAP.
        let pixels =
            unsafe { std::slice::from_raw_parts_mut(bits.cast::<u8>(), image.as_raw().len()) };
        for (src, dst) in image
            .as_raw()
            .chunks_exact(4)
            .zip(pixels.chunks_exact_mut(4))
        {
            dst.copy_from_slice(&[src[2], src[1], src[0], 255]);
        }
        unsafe {
            output.write(bitmap);
            alpha.write(WTSAT_RGB);
        }
        Ok(())
    }
}

fn read_stream(stream: &IStream) -> Result<Vec<u8>> {
    unsafe { stream.Seek(0, STREAM_SEEK_SET, None)? };
    let mut bytes = Vec::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let mut count = 0;
        unsafe {
            stream
                .Read(
                    buffer.as_mut_ptr().cast(),
                    buffer.len() as u32,
                    Some(&mut count),
                )
                .ok()?
        };
        let count = count as usize;
        if count == 0 {
            return Ok(bytes);
        }
        if count > buffer.len() || bytes.len() + count > MAX_RAW_BYTES {
            return Err(E_FAIL.into());
        }
        bytes.try_reserve(count).map_err(|_| Error::from(E_FAIL))?;
        bytes.extend_from_slice(&buffer[..count]);
    }
}

/// # Safety
/// COM supplies readable GUIDs and a writable interface output slot.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn DllGetClassObject(
    class: *const GUID,
    iid: *const GUID,
    output: *mut *mut c_void,
) -> HRESULT {
    if class.is_null() || iid.is_null() || output.is_null() {
        return E_POINTER;
    }
    unsafe { output.write(std::ptr::null_mut()) };
    if unsafe { *class } != PROVIDER {
        return CLASS_E_CLASSNOTAVAILABLE;
    }
    let factory: IClassFactory = Factory {
        _module: ModuleRef::new(),
    }
    .into();
    unsafe { factory.query(iid, output) }
}

#[unsafe(no_mangle)]
pub extern "system" fn DllCanUnloadNow() -> HRESULT {
    if OBJECTS.load(Ordering::SeqCst) == 0 && LOCKS.load(Ordering::SeqCst) == 0 {
        S_OK
    } else {
        S_FALSE
    }
}
