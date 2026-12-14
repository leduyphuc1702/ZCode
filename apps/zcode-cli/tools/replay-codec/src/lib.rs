use lz4_flex::block::{compress_into, decompress_into, get_maximum_output_size};
use std::cell::RefCell;

// 协议限制为 4096 个 UTF-16 码元。仅在同步调用期间借用缓冲区，调用方复制结果。
const CAPACITY: usize = 4096 * 2;
const SCRATCH: usize = get_maximum_output_size(CAPACITY);
thread_local! {
    static BUFFER: RefCell<[u8; CAPACITY + SCRATCH]> = const { RefCell::new([0; CAPACITY + SCRATCH]) };
}

#[no_mangle]
pub extern "C" fn buffer() -> *mut u8 {
    BUFFER.with_borrow_mut(|buf| buf.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pack(len: usize) -> usize {
    if len == 0 || len > CAPACITY {
        return 0;
    }
    BUFFER.with_borrow_mut(|buf| {
        let (data, scratch) = buf.split_at_mut(CAPACITY);
        match compress_into(&data[..len], scratch) {
            Ok(size) if size < len => {
                data[..size].copy_from_slice(&scratch[..size]);
                size
            }
            _ => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn unpack(len: usize, expected: usize) -> usize {
    if len == 0 || len >= expected || expected > CAPACITY {
        return 0;
    }
    BUFFER.with_borrow_mut(|buf| {
        let (data, scratch) = buf.split_at_mut(CAPACITY);
        match decompress_into(&data[..len], &mut scratch[..expected]) {
            Ok(size) if size == expected => {
                data[..size].copy_from_slice(&scratch[..size]);
                size
            }
            _ => 0,
        }
    })
}

// Node-API 与 Wasm 使用同一 LZ4 块格式。JS 只传入同步借用的预览缓冲区。
#[cfg(feature = "native")]
mod native {
    use super::*;
    use napi::bindgen_prelude::Buffer;
    use napi_derive::napi;

    #[napi]
    pub fn compress_preview(mut data: Buffer, length: u32) -> u32 {
        let len = length as usize;
        if len == 0 || len > CAPACITY || len > data.len() {
            return 0;
        }
        BUFFER.with_borrow_mut(|scratch| match compress_into(&data[..len], scratch) {
            Ok(size) if size < len => {
                data[..size].copy_from_slice(&scratch[..size]);
                size as u32
            }
            _ => 0,
        })
    }

    #[napi]
    pub fn expand_preview(mut data: Buffer, length: u32, expected: u32) -> u32 {
        let len = length as usize;
        let expected = expected as usize;
        if len == 0 || len >= expected || expected > CAPACITY || expected > data.len() {
            return 0;
        }
        BUFFER.with_borrow_mut(|scratch| {
            match decompress_into(&data[..len], &mut scratch[..expected]) {
                Ok(size) if size == expected => {
                    data[..size].copy_from_slice(&scratch[..size]);
                    size as u32
                }
                _ => 0,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_round_trip_and_invalid_lengths() {
        let text = [0x00, 0xd8, 0, 0, 0x2d, 0x4e].repeat(1000);
        BUFFER.with_borrow_mut(|buf| buf[..text.len()].copy_from_slice(&text));
        let size = pack(text.len());
        assert!(size > 0 && size < text.len());
        assert_eq!(unpack(size, text.len()), text.len());
        BUFFER.with_borrow(|buf| assert_eq!(&buf[..text.len()], &text));
        assert_eq!(pack(CAPACITY + 1), 0);
        assert_eq!(unpack(size, CAPACITY + 1), 0);
        assert_eq!(unpack(CAPACITY + 1, text.len()), 0);
        assert_eq!(unpack(0, text.len()), 0);
    }
}
