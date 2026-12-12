//! mSBC 解码器 —— 从 MiMouse M-AI 内置 `mi-sbc` 2.0.0 的 C 源码移植
//!
//! 咪鼠 MK17 的键盘麦克风不是系统录音设备：音频走厂商 HID 集合（Usage Page
//! `0xFF12`）的 mSBC 压缩流，由 report `0x1B` 送上来。mSBC 是 HFP 宽带语音用的
//! SBC 变体（syncword `0xAD`），不是私有格式。
//!
//! 实测参数（2026-12-12，蓝牙 HID `Col02`）：
//!
//! - report `0x1B` 共 62 字节：`[0x1B][序号][60 字节负载]`
//! - 60 字节 = 3 段 × 20 字节，每段是 mSBC 帧去掉 4 字节帧头后的部分
//! - 补 `AD 31 0C` 成 23 字节即可解码：`AD`=mSBC syncword、`0x31`=8 子带/单声道/
//!   16kHz/loudness 分配、`0x0C`=bitpool 12
//! - 每段 80 样本（10 blocks × 8 subbands），3 段 = 240 样本 = 15ms
//! - 16000 / 240 = 66.7 fps，实测 66.9 fps
//!
//! 输出与官方客户端逐样本一致：基准数据 `testdata/msbc_pcm_ref.bin` 是同一批
//! 真实帧经 Python 移植版解出的 9600 个样本，单元测试逐样本比对。

use super::tables::{OFFSET8, PROTO_8_80M0, PROTO_8_80M1, SYNMATRIX_8};

pub(crate) const MSBC_SAMPLE_RATE: u32 = 16_000;
/// 一条 report `0x1B` 负载的固定长度：3 段 × 20 字节
pub(crate) const PAYLOAD_LEN: usize = 60;
/// 每段的负载长度（mSBC 帧头之外的 20 字节）
const BLOCK_LEN: usize = 20;
/// 每段解出的样本数：10 blocks × 8 subbands
pub(crate) const SAMPLES_PER_BLOCK: usize = 80;
/// 一条负载解出的样本总数
pub(crate) const SAMPLES_PER_PAYLOAD: usize = SAMPLES_PER_BLOCK * 3;

const SBC_SYNCWORD: u8 = 0x9C;
const MSBC_SYNCWORD: u8 = 0xAD;
const MSBC_BLOCKS: usize = 10;
const MSBC_HEADER: [u8; 3] = [MSBC_SYNCWORD, 0x31, 0x0C];

const SAMPLE_RATES: [u32; 4] = [16_000, 32_000, 44_100, 48_000];

const CHANNEL_MONO: u8 = 0;
const CHANNEL_DUAL: u8 = 1;
const CHANNEL_STEREO: u8 = 2;
const CHANNEL_JOINT: u8 = 3;

const AM_LOUDNESS: u8 = 0;
const AM_SNR: u8 = 1;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DecodeError {
    TooShort,
    UnknownSync(u8),
    BitpoolOverflow,
    Truncated,
    PcmOverflow,
}

/// 有状态解码器。合成滤波器带跨帧记忆，所以必须复用同一个实例。
pub(crate) struct MsbcDecoder {
    vfifo: [i32; 170],
    offset: [i32; 16],
}

impl Default for MsbcDecoder {
    fn default() -> Self {
        let mut offset = [0i32; 16];
        for (i, slot) in offset.iter_mut().enumerate() {
            *slot = 10 * i as i32 + 10;
        }
        Self {
            vfifo: [0; 170],
            offset,
        }
    }
}

impl MsbcDecoder {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 解一条 report `0x1B` 的 60 字节负载，返回 240 个 16kHz 单声道样本。
    ///
    /// 单段坏掉不影响其余两段：跳过坏段、补等长静音，保证时间轴不漂移
    /// （蓝牙偶尔掉一帧时，宁可听见半毫秒静音也不要整条流错位）。
    pub(crate) fn decode_payload(&mut self, payload: &[u8]) -> Vec<i16> {
        let mut out = Vec::with_capacity(SAMPLES_PER_PAYLOAD);
        for n in 0..(payload.len() / BLOCK_LEN) {
            let block = &payload[n * BLOCK_LEN..(n + 1) * BLOCK_LEN];
            let mut frame = [0u8; BLOCK_LEN + MSBC_HEADER.len()];
            frame[..MSBC_HEADER.len()].copy_from_slice(&MSBC_HEADER);
            frame[MSBC_HEADER.len()..].copy_from_slice(block);
            match self.decode_frame(&frame) {
                Ok(samples) => out.extend(samples),
                Err(_) => out.extend(std::iter::repeat(0i16).take(SAMPLES_PER_BLOCK)),
            }
        }
        out
    }

    /// 解一帧完整的 SBC / mSBC（mSBC 是 23 字节）。
    fn decode_frame(&mut self, data: &[u8]) -> Result<Vec<i16>, DecodeError> {
        if data.len() < 4 {
            return Err(DecodeError::TooShort);
        }
        let sync = data[0];
        let (b1, b2) = (data[1], data[2]);
        let mut subband_mode = b1 & 0x01;
        let mut alloc_method = (b1 >> 1) & 0x01;
        let mut channel_mode = (b1 >> 2) & 0x03;
        let block_mode = (b1 >> 4) & 0x03;
        let mut sri = (b1 >> 6) & 0x03;
        let mut bitpool = b2;

        let (blocks, subbands) = match sync {
            SBC_SYNCWORD => (
                (block_mode as usize + 1) << 2,
                (subband_mode as usize + 1) << 2,
            ),
            MSBC_SYNCWORD => {
                if b1 == 0 && b2 == 0 {
                    // mSBC 的空帧头约定：按 8 子带 / bitpool 26 处理
                    sri = 0;
                    channel_mode = CHANNEL_MONO;
                    alloc_method = AM_LOUDNESS;
                    subband_mode = 0;
                    bitpool = 26;
                }
                (MSBC_BLOCKS, (subband_mode as usize + 1) << 2)
            }
            other => return Err(DecodeError::UnknownSync(other)),
        };

        let num_channels = if channel_mode == CHANNEL_MONO { 1 } else { 2 };
        let pcm_length = blocks * subbands;
        let sample_rate = SAMPLE_RATES[sri as usize];
        if pcm_length > 128 {
            return Err(DecodeError::PcmOverflow);
        }

        let bitpool_limit = if channel_mode == CHANNEL_MONO || channel_mode == CHANNEL_DUAL {
            subbands << 4
        } else {
            subbands << 5
        };
        if bitpool as usize > bitpool_limit {
            return Err(DecodeError::BitpoolOverflow);
        }

        let mut consumed = 32usize;
        let joint = if channel_mode == CHANNEL_JOINT {
            if data.len() < 5 {
                return Err(DecodeError::Truncated);
            }
            let mut joint = 0u32;
            for sb in 0..subbands.saturating_sub(1) {
                joint |= (((data[4] >> (7 - sb)) & 0x01) as u32) << sb;
            }
            consumed += subbands;
            joint
        } else {
            0
        };

        let mut scale_factor = [[0u8; 8]; 2];
        let mut bits = [[0u8; 8]; 2];
        let mut mem = [[0i32; 8]; 2];

        // 缩放因子：每子带 4 bit
        for ch in 0..num_channels {
            for sb in 0..subbands {
                let byte_i = consumed >> 3;
                if byte_i >= data.len() {
                    return Err(DecodeError::Truncated);
                }
                scale_factor[ch][sb] = (data[byte_i] >> (4 - (consumed & 0x7))) & 0x0F;
                consumed += 4;
            }
        }

        for ch in 0..num_channels {
            bit_allocation(
                subbands,
                bitpool as i32,
                alloc_method,
                sri as usize,
                &scale_factor[ch],
                &mut bits[ch],
                &mut mem[ch],
            );
        }

        let mut levels = [[0i32; 8]; 2];
        for ch in 0..num_channels {
            for sb in 0..subbands {
                levels[ch][sb] = (1i32 << bits[ch][sb]) - 1;
            }
        }

        let mut pcm_channels: Vec<Vec<i32>> = vec![vec![0i32; pcm_length]; num_channels];

        // 读量化样本 + 反量化
        for blk in 0..blocks {
            for ch in 0..num_channels {
                let base = blk * subbands;
                for sb in 0..subbands {
                    let level = levels[ch][sb];
                    if level <= 0 {
                        pcm_channels[ch][base + sb] = 0;
                        continue;
                    }
                    let nb = bits[ch][sb] as usize;
                    let mut value: i32 = 0;
                    for bit in 0..nb {
                        let byte_i = consumed >> 3;
                        if byte_i >= data.len() {
                            return Err(DecodeError::Truncated);
                        }
                        if (data[byte_i] >> (7 - (consumed & 0x7))) & 0x01 == 1 {
                            value |= 1 << (nb - bit - 1);
                        }
                        consumed += 1;
                    }
                    let sf = scale_factor[ch][sb] as i32;
                    // 被除数非负，整数除法即向下取整
                    pcm_channels[ch][base + sb] = ((((value << 1) | 1) << sf) / level) - (1 << sf);
                }
            }
        }

        if channel_mode == CHANNEL_JOINT {
            for blk in 0..blocks {
                let base = blk * subbands;
                for sb in 0..subbands {
                    if joint & (1 << sb) != 0 {
                        let i = base + sb;
                        let t0 = pcm_channels[0][i];
                        let t1 = pcm_channels[1][i];
                        pcm_channels[0][i] = t0 + t1;
                        pcm_channels[1][i] = t0 - t1;
                    }
                }
            }
        }

        if subbands == 8 {
            for ch in 0..num_channels {
                self.synthesize_eight(&mut pcm_channels[ch], blocks);
            }
        }

        let mut out = Vec::with_capacity(pcm_length * num_channels);
        if num_channels == 2 {
            for i in 0..pcm_length {
                out.push(clamp_i16(pcm_channels[0][i]));
                out.push(clamp_i16(pcm_channels[1][i]));
            }
        } else {
            for value in &pcm_channels[0] {
                out.push(clamp_i16(*value));
            }
        }
        let _ = sample_rate;
        Ok(out)
    }

    /// 8 子带合成滤波器（对应 C 的 `SbcSynthesizeEight`）。
    fn synthesize_eight(&mut self, pcm_sample: &mut [i32], blocks: usize) {
        for blk in 0..blocks {
            let base = blk * 8;

            for i in 0..16 {
                let syn = SYNMATRIX_8[i];
                self.offset[i] -= 1;
                if self.offset[i] < 0 {
                    self.offset[i] = 159;
                    let head: [i32; 9] = self.vfifo[0..9].try_into().unwrap();
                    self.vfifo[160..169].copy_from_slice(&head);
                }

                let mut acc: i32 = 0;
                for k in 0..8 {
                    acc = acc.wrapping_add(syn[k].wrapping_mul(pcm_sample[base + k]));
                }
                let idx = self.offset[i] as usize;
                self.vfifo[idx] = acc >> 15;
            }

            let mut idx = 0usize;
            for i in 0..8 {
                let j = self.offset[i] as usize;
                let k = self.offset[i + 8] as usize;

                let mut acc: i32 = 0;
                for m in 0..5 {
                    acc =
                        acc.wrapping_add(self.vfifo[j + m * 2].wrapping_mul(PROTO_8_80M0[idx + m]));
                    acc = acc.wrapping_add(
                        self.vfifo[k + m * 2 + 1].wrapping_mul(PROTO_8_80M1[idx + m]),
                    );
                }

                pcm_sample[base + i] = acc >> 16;
                idx += 5;
            }
        }
    }
}

fn clamp_i16(value: i32) -> i16 {
    value.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16
}

/// 比特分配（对应 C 的 mono / dual channel 分支）。
fn bit_allocation(
    subbands: usize,
    bitpool: i32,
    alloc_method: u8,
    sri: usize,
    scale_factor: &[u8; 8],
    bits: &mut [u8; 8],
    mem: &mut [i32; 8],
) {
    let mut max_bitneed: i32 = 0;
    for sb in 0..subbands {
        let need = if alloc_method == AM_SNR {
            i32::from(scale_factor[sb])
        } else if scale_factor[sb] == 0 {
            -5
        } else {
            let loudness = i32::from(scale_factor[sb]) - OFFSET8[sri][sb];
            if loudness > 0 {
                loudness / 2
            } else {
                loudness
            }
        };
        mem[sb] = need;
        if need > max_bitneed {
            max_bitneed = need;
        }
    }

    let mut bitcount: i32 = 0;
    let mut slicecount: i32 = 0;
    let mut bitslice = max_bitneed + 1;

    loop {
        bitslice -= 1;
        bitcount += slicecount;
        slicecount = 0;
        for sb in 0..subbands {
            if bitslice + 1 < mem[sb] && mem[sb] < bitslice + 16 {
                slicecount += 1;
            } else if mem[sb] == bitslice + 1 {
                slicecount += 2;
            }
        }
        if bitcount + slicecount >= bitpool {
            break;
        }
    }

    if bitcount + slicecount == bitpool {
        bitcount += slicecount;
        bitslice -= 1;
    }

    for sb in 0..subbands {
        if mem[sb] < bitslice + 2 {
            bits[sb] = 0;
        } else {
            let v = mem[sb] - bitslice;
            bits[sb] = if v > 16 { 16 } else { v as u8 };
        }
    }

    for sb in 0..subbands {
        if bitcount >= bitpool {
            break;
        }
        if (2..16).contains(&bits[sb]) {
            bits[sb] += 1;
            bitcount += 1;
        } else if mem[sb] == bitslice + 1 && bitpool > bitcount + 1 {
            bits[sb] = 2;
            bitcount += 2;
        }
    }

    for sb in 0..subbands {
        if bitcount >= bitpool {
            break;
        }
        if bits[sb] < 16 {
            bits[sb] += 1;
            bitcount += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payloads() -> &'static [u8] {
        include_bytes!("testdata/msbc_payload.bin")
    }

    fn reference_pcm() -> &'static [u8] {
        include_bytes!("testdata/msbc_pcm_ref.bin")
    }

    #[test]
    fn matches_python_port_sample_for_sample() {
        let payload = payloads();
        assert_eq!(payload.len() % PAYLOAD_LEN, 0, "基准数据应是整条负载");
        let frames = payload.len() / PAYLOAD_LEN;
        let mut decoder = MsbcDecoder::new();
        let mut got: Vec<i16> = Vec::new();
        for n in 0..frames {
            let chunk = &payload[n * PAYLOAD_LEN..(n + 1) * PAYLOAD_LEN];
            let samples = decoder.decode_payload(chunk);
            assert_eq!(
                samples.len(),
                SAMPLES_PER_PAYLOAD,
                "第 {n} 条负载应解出 {SAMPLES_PER_PAYLOAD} 个样本"
            );
            got.extend(samples);
        }

        let raw = reference_pcm();
        let expected: Vec<i16> = raw
            .chunks_exact(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        assert_eq!(got.len(), expected.len(), "样本总数应与 Python 版一致");

        let mismatches: Vec<usize> = got
            .iter()
            .zip(&expected)
            .enumerate()
            .filter(|(_, (a, b))| *a != *b)
            .map(|(i, _)| i)
            .take(5)
            .collect();
        assert!(
            mismatches.is_empty(),
            "第 {mismatches:?} 个样本不一致：Rust={:?} Python={:?}",
            mismatches.iter().map(|i| got[*i]).collect::<Vec<_>>(),
            mismatches.iter().map(|i| expected[*i]).collect::<Vec<_>>()
        );
    }

    #[test]
    fn silence_payload_decodes_without_panic() {
        let mut decoder = MsbcDecoder::new();
        for payload in [vec![0u8; PAYLOAD_LEN], vec![0xFFu8; PAYLOAD_LEN]] {
            assert_eq!(decoder.decode_payload(&payload).len(), SAMPLES_PER_PAYLOAD);
        }
    }

    #[test]
    fn sample_rate_and_frame_shape_are_msbc() {
        // 60 字节 / 3 段 = 每段 20 字节，23 字节帧（20 + 3 字节头）解 80 样本
        assert_eq!(PAYLOAD_LEN / BLOCK_LEN, 3);
        assert_eq!(SAMPLES_PER_BLOCK * 3, SAMPLES_PER_PAYLOAD);
        // 66.7 fps × 240 样本 = 16000
        assert_eq!(MSBC_SAMPLE_RATE as usize, SAMPLES_PER_PAYLOAD * 200 / 3);
    }
}
