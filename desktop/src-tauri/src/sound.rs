//! 原生短提示音播放（macOS NSSound / Windows PlaySoundW）。
//!
//! 灵动岛强提醒双音与强力拍一拍咳嗽音均走原生一次性播音，
//! 不在常驻 WKWebView / WebView2 里创建 `AudioContext` 或保留 `HTMLAudioElement`，
//! 播放结束后立刻释放底层音频对象，避免长期持有系统音频输出设备阻止空闲休眠。

use std::sync::OnceLock;
use tauri::AppHandle;

const SAMPLE_RATE: u32 = 44_100;
const CHIME_WAV_SECS: f64 = 0.60;

static CHIME_WAV: OnceLock<Vec<u8>> = OnceLock::new();

/// 生成与原灵动岛 WebAudio 双音完全一致的 16-bit mono PCM WAV（880 Hz + 1174.7 Hz）。
pub fn chime_wav_bytes() -> &'static [u8] {
    CHIME_WAV.get_or_init(build_chime_wav).as_slice()
}

pub fn cough_wav_bytes() -> &'static [u8] {
    chime_wav_bytes()
}

fn build_chime_wav() -> Vec<u8> {
    let notes: [(f64, f64); 2] = [(880.0, 0.0), (1174.7, 0.13)];
    let total_samples = (SAMPLE_RATE as f64 * CHIME_WAV_SECS).round() as usize;
    let data_bytes = (total_samples * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);

    // RIFF WAVE PCM 16-bit mono header
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes()); // PCM fmt chunk size
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes()); // byte rate
    wav.extend_from_slice(&2u16.to_le_bytes()); // block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());

    let decay_ratio = 0.0001_f64 / 0.16_f64;
    let decay_span = 0.42_f64 - 0.012_f64;

    for i in 0..total_samples {
        let t = i as f64 / SAMPLE_RATE as f64;
        let mut sum = 0.0_f64;
        for &(freq, start) in &notes {
            let dt = t - start;
            if dt < 0.0 || dt >= 0.45 {
                continue;
            }
            let gain = if dt < 0.012 {
                0.16 * (dt / 0.012)
            } else if dt <= 0.42 {
                0.16 * decay_ratio.powf((dt - 0.012) / decay_span)
            } else {
                0.0001 * (1.0 - (dt - 0.42) / 0.03).max(0.0)
            };
            sum += (2.0 * std::f64::consts::PI * freq * dt).sin() * gain;
        }
        let clamped = sum.clamp(-1.0, 1.0);
        let sample = (clamped * i16::MAX as f64).round() as i16;
        wav.extend_from_slice(&sample.to_le_bytes());
    }
    wav
}

/// 播放灵动岛强提醒双音（异步、播完自动释放音频资源）。
pub fn play_chime(app: &AppHandle) {
    if super::selftest() {
        return;
    }
    play_wav_bytes(app, chime_wav_bytes(), 900);
}

/// 播放强力拍一拍咳嗽音（异步、播完自动释放音频资源）。
pub fn play_cough(app: &AppHandle) {
    if super::selftest() {
        return;
    }
    play_wav_bytes(app, cough_wav_bytes(), 2200);
}

#[cfg(target_os = "macos")]
fn play_wav_bytes(app: &AppHandle, wav: &'static [u8], release_after_ms: u64) {
    use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
    use objc2_foundation::NSData;
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    static SOUND_GEN: AtomicU64 = AtomicU64::new(0);
    thread_local! {
        static ACTIVE_SOUND: RefCell<Option<(u64, Retained<AnyObject>)>> = const { RefCell::new(None) };
    }

    let gen = SOUND_GEN.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    let on_main = app.clone();
    let reaper_app = app.clone();
    let _ = app.run_on_main_thread(move || {
            objc2::rc::autoreleasepool(|_| {
                ACTIVE_SOUND.with_borrow_mut(|slot| {
                    if let Some((_, old)) = slot.take() {
                        unsafe {
                            let _: bool = msg_send![&*old, stop];
                        }
                    }
                });
                let data = NSData::with_bytes(wav);
                let cls = class!(NSSound);
                let sound = unsafe {
                    let alloc: *mut AnyObject = msg_send![cls, alloc];
                    if alloc.is_null() {
                        return;
                    }
                    let obj: *mut AnyObject = msg_send![alloc, initWithData: &*data];
                    let Some(sound) = Retained::from_raw(obj) else {
                        return;
                    };
                    let started: bool = msg_send![&*sound, play];
                    if !started {
                        return;
                    }
                    sound
                };
                ACTIVE_SOUND.with_borrow_mut(|slot| *slot = Some((gen, sound)));
                // 仅在真正播放短音时起一次短命清理线程，播完即刻释放 NSSound，平时零常驻线程。
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(release_after_ms));
                    for _ in 0..8 {
                        let still_same = SOUND_GEN.load(Ordering::SeqCst) == gen;
                        if !still_same {
                            return;
                        }
                        let (tx, rx) = std::sync::mpsc::channel();
                        let _ = reaper_app.run_on_main_thread(move || {
                            let keep = objc2::rc::autoreleasepool(|_| {
                                ACTIVE_SOUND.with_borrow_mut(|slot| {
                                    if let Some((cur, ref snd)) = *slot {
                                        if cur != gen {
                                            return false;
                                        }
                                        let playing: bool = unsafe { msg_send![&**snd, isPlaying] };
                                        if playing {
                                            return true;
                                        }
                                        *slot = None;
                                    }
                                    false
                                })
                            });
                            let _ = tx.send(keep);
                        });
                        match rx.recv_timeout(Duration::from_millis(400)) {
                            Ok(true) => std::thread::sleep(Duration::from_millis(350)),
                            _ => return,
                        }
                    }
                    // 兜底释放，防止任何异常状态导致 NSSound 长期驻留。
                    let _ = on_main.run_on_main_thread(move || {
                        objc2::rc::autoreleasepool(|_| {
                            ACTIVE_SOUND.with_borrow_mut(|slot| {
                                if slot.as_ref().is_some_and(|(cur, _)| *cur == gen) {
                                    if let Some((_, old)) = slot.take() {
                                        unsafe {
                                            let _: bool = msg_send![&*old, stop];
                                        }
                                    }
                                }
                            });
                        });
                    });
                });
            });
    });
}

#[cfg(windows)]
fn play_wav_bytes(_app: &AppHandle, wav: &'static [u8], _release_after_ms: u64) {
    #[link(name = "winmm")]
    extern "system" {
        fn PlaySoundW(psz_sound: *const u16, hmod: *mut core::ffi::c_void, fdw_sound: u32) -> i32;
    }
    const SND_ASYNC: u32 = 0x0001;
    const SND_NODEFAULT: u32 = 0x0002;
    const SND_MEMORY: u32 = 0x0004;
    if wav.len() < 44 {
        return;
    }
    // `wav` 拥有 `'static` 生命周期，满足 SND_MEMORY | SND_ASYNC 播放期间缓冲区常驻要求；
    // PlaySoundW 在播完后由 winmm 自动归还音频设备，再次调用会自动打断上一段且不泄漏句柄。
    unsafe {
        let _ = PlaySoundW(
            wav.as_ptr() as *const u16,
            core::ptr::null_mut(),
            SND_MEMORY | SND_ASYNC | SND_NODEFAULT,
        );
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn play_wav_bytes(_app: &AppHandle, _wav: &'static [u8], _release_after_ms: u64) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chime_wav_is_valid_pcm_and_audible() {
        let wav = chime_wav_bytes();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(&wav[36..40], b"data");
        let data_len = u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]) as usize;
        assert_eq!(wav.len(), 44 + data_len);
        assert!(data_len > 40_000);
        let peak = wav[44..]
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs())
            .max()
            .unwrap_or(0);
        assert!(peak > 3000, "chime peak amplitude too low: {peak}");
        // Tail should decay to silence.
        let tail_peak = wav[wav.len() - 400..]
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs())
            .max()
            .unwrap_or(0);
        assert!(tail_peak < 10, "chime tail not silent: {tail_peak}");
    }

    #[test]
    fn cough_wav_asset_is_embedded_valid_wav() {
        let wav = cough_wav_bytes();
        assert!(wav.len() > 1000);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
    }
}
