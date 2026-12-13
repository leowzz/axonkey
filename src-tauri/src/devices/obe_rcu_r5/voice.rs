//! OBE_RCU_R5 voice: three encrypted 20-byte blocks form one 60-byte SBC body.

const BLOCK_BYTES: usize = 20;
const BODY_BYTES: usize = 60;
const REPORT_BYTES: usize = 61;
const SBC_SAMPLES: usize = 128;
const SBC_BLOCKS: usize = 16;
const SBC_SUBBANDS: usize = 8;
const SBC_BITPOOL: i32 = 28;
const PERMUTATION: [usize; BLOCK_BYTES] = [
    0, 12, 13, 3, 4, 9, 10, 11, 16, 17, 18, 19, 5, 6, 14, 15, 1, 2, 7, 8,
];

const fn fixed_const(x: u32) -> i16 {
    (x >> 16) as u16 as i16
}

const PROTO_8_80: [i16; 80] = [
    fixed_const(0x00000000),
    fixed_const(0x0083D8D4),
    fixed_const(0x0172E691),
    fixed_const(0x034FD9E0),
    fixed_const(0x116860F5),
    fixed_const(0x259ED8EB),
    fixed_const(0xEE979F0B),
    fixed_const(0x034FD9E0),
    fixed_const(0xFE8D196F),
    fixed_const(0x0083D8D4),
    fixed_const(0x000A42E6),
    fixed_const(0x0089DE90),
    fixed_const(0x020E372C),
    fixed_const(0x02447D75),
    fixed_const(0x153E7D35),
    fixed_const(0x253844DE),
    fixed_const(0xF2625120),
    fixed_const(0x03EBE849),
    fixed_const(0xFF1ACF26),
    fixed_const(0x0074E5CF),
    fixed_const(0x00167EE3),
    fixed_const(0x0082B6EC),
    fixed_const(0x02AD6794),
    fixed_const(0x00BFA1FF),
    fixed_const(0x18FAB36D),
    fixed_const(0x24086BF5),
    fixed_const(0xF5FF2BF8),
    fixed_const(0x04270CA8),
    fixed_const(0xFF93E21B),
    fixed_const(0x0060C1E9),
    fixed_const(0x002458FC),
    fixed_const(0x0069F16C),
    fixed_const(0x03436717),
    fixed_const(0xFEBDD6E5),
    fixed_const(0x1C7762DF),
    fixed_const(0x221D9DE0),
    fixed_const(0xF950DCFC),
    fixed_const(0x0412523E),
    fixed_const(0xFFF44825),
    fixed_const(0x004AB4C5),
    fixed_const(0x0035FF13),
    fixed_const(0x003B1FA4),
    fixed_const(0x03C04499),
    fixed_const(0xFC4086B8),
    fixed_const(0x1F8E43F2),
    fixed_const(0x1F8E43F2),
    fixed_const(0xFC4086B8),
    fixed_const(0x03C04499),
    fixed_const(0x003B1FA4),
    fixed_const(0x0035FF13),
    fixed_const(0x004AB4C5),
    fixed_const(0xFFF44825),
    fixed_const(0x0412523E),
    fixed_const(0xF950DCFC),
    fixed_const(0x221D9DE0),
    fixed_const(0x1C7762DF),
    fixed_const(0xFEBDD6E5),
    fixed_const(0x03436717),
    fixed_const(0x0069F16C),
    fixed_const(0x002458FC),
    fixed_const(0x0060C1E9),
    fixed_const(0xFF93E21B),
    fixed_const(0x04270CA8),
    fixed_const(0xF5FF2BF8),
    fixed_const(0x24086BF5),
    fixed_const(0x18FAB36D),
    fixed_const(0x00BFA1FF),
    fixed_const(0x02AD6794),
    fixed_const(0x0082B6EC),
    fixed_const(0x00167EE3),
    fixed_const(0x0074E5CF),
    fixed_const(0xFF1ACF26),
    fixed_const(0x03EBE849),
    fixed_const(0xF2625120),
    fixed_const(0x253844DE),
    fixed_const(0x153E7D35),
    fixed_const(0x02447D75),
    fixed_const(0x020E372C),
    fixed_const(0x0089DE90),
    fixed_const(0x000A42E6),
];

const COSTAB_8: [i16; 128] = [
    fixed_const(0x2D413CCD),
    fixed_const(0xD2BEC333),
    fixed_const(0xD2BEC333),
    fixed_const(0x2D413CCD),
    fixed_const(0x2D413CCD),
    fixed_const(0xD2BEC333),
    fixed_const(0xD2BEC333),
    fixed_const(0x2D413CCD),
    fixed_const(0x238E7673),
    fixed_const(0xC13AD060),
    fixed_const(0x0C7C5C1E),
    fixed_const(0x3536CC52),
    fixed_const(0xCAC933AE),
    fixed_const(0xF383A3E2),
    fixed_const(0x3EC52FA0),
    fixed_const(0xDC71898D),
    fixed_const(0x187DE2A7),
    fixed_const(0xC4DF2862),
    fixed_const(0x3B20D79E),
    fixed_const(0xE7821D59),
    fixed_const(0xE7821D59),
    fixed_const(0x3B20D79E),
    fixed_const(0xC4DF2862),
    fixed_const(0x187DE2A7),
    fixed_const(0x0C7C5C1E),
    fixed_const(0xDC71898D),
    fixed_const(0x3536CC52),
    fixed_const(0xC13AD060),
    fixed_const(0x3EC52FA0),
    fixed_const(0xCAC933AE),
    fixed_const(0x238E7673),
    fixed_const(0xF383A3E2),
    fixed_const(0x00000000),
    fixed_const(0x00000000),
    fixed_const(0x00000000),
    fixed_const(0x00000000),
    fixed_const(0x00000000),
    fixed_const(0x00000000),
    fixed_const(0x00000000),
    fixed_const(0x00000000),
    fixed_const(0xF383A3E2),
    fixed_const(0x238E7673),
    fixed_const(0xCAC933AE),
    fixed_const(0x3EC52FA0),
    fixed_const(0xC13AD060),
    fixed_const(0x3536CC52),
    fixed_const(0xDC71898D),
    fixed_const(0x0C7C5C1E),
    fixed_const(0xE7821D59),
    fixed_const(0x3B20D79E),
    fixed_const(0xC4DF2862),
    fixed_const(0x187DE2A7),
    fixed_const(0x187DE2A7),
    fixed_const(0xC4DF2862),
    fixed_const(0x3B20D79E),
    fixed_const(0xE7821D59),
    fixed_const(0xDC71898D),
    fixed_const(0x3EC52FA0),
    fixed_const(0xF383A3E2),
    fixed_const(0xCAC933AE),
    fixed_const(0x3536CC52),
    fixed_const(0x0C7C5C1E),
    fixed_const(0xC13AD060),
    fixed_const(0x238E7673),
    fixed_const(0xD2BEC333),
    fixed_const(0x2D413CCD),
    fixed_const(0x2D413CCD),
    fixed_const(0xD2BEC333),
    fixed_const(0xD2BEC333),
    fixed_const(0x2D413CCD),
    fixed_const(0x2D413CCD),
    fixed_const(0xD2BEC333),
    fixed_const(0xCAC933AE),
    fixed_const(0x0C7C5C1E),
    fixed_const(0x3EC52FA0),
    fixed_const(0x238E7673),
    fixed_const(0xDC71898D),
    fixed_const(0xC13AD060),
    fixed_const(0xF383A3E2),
    fixed_const(0x3536CC52),
    fixed_const(0xC4DF2862),
    fixed_const(0xE7821D59),
    fixed_const(0x187DE2A7),
    fixed_const(0x3B20D79E),
    fixed_const(0x3B20D79E),
    fixed_const(0x187DE2A7),
    fixed_const(0xE7821D59),
    fixed_const(0xC4DF2862),
    fixed_const(0xC13AD060),
    fixed_const(0xCAC933AE),
    fixed_const(0xDC71898D),
    fixed_const(0xF383A3E2),
    fixed_const(0x0C7C5C1E),
    fixed_const(0x238E7673),
    fixed_const(0x3536CC52),
    fixed_const(0x3EC52FA0),
    fixed_const(0xC0000000),
    fixed_const(0xC0000000),
    fixed_const(0xC0000000),
    fixed_const(0xC0000000),
    fixed_const(0xC0000000),
    fixed_const(0xC0000000),
    fixed_const(0xC0000000),
    fixed_const(0xC0000000),
    fixed_const(0xC13AD060),
    fixed_const(0xCAC933AE),
    fixed_const(0xDC71898D),
    fixed_const(0xF383A3E2),
    fixed_const(0x0C7C5C1E),
    fixed_const(0x238E7673),
    fixed_const(0x3536CC52),
    fixed_const(0x3EC52FA0),
    fixed_const(0xC4DF2862),
    fixed_const(0xE7821D59),
    fixed_const(0x187DE2A7),
    fixed_const(0x3B20D79E),
    fixed_const(0x3B20D79E),
    fixed_const(0x187DE2A7),
    fixed_const(0xE7821D59),
    fixed_const(0xC4DF2862),
    fixed_const(0xCAC933AE),
    fixed_const(0x0C7C5C1E),
    fixed_const(0x3EC52FA0),
    fixed_const(0x238E7673),
    fixed_const(0xDC71898D),
    fixed_const(0xC13AD060),
    fixed_const(0xF383A3E2),
    fixed_const(0x3536CC52),
];

const LOUDNESS_8_16KHZ: [i32; SBC_SUBBANDS] = [-2, 0, 0, 0, 0, 0, 0, 1];

const COOLTABLE: [u32; 17] = [
    0, 0, 0x55555555, 0x24924925, 0x11111111, 0x08421084, 0x04104104, 0x02040810, 0x01010101,
    0x00804020, 0x00401004, 0x00200400, 0x00100100, 0x00080040, 0x00040010, 0x00020004, 0x00010001,
];

/// Per-instance mSBC 8-subband decoder state so concurrent OBE_RCU_R5 streams
/// never cross-contaminate synthesis filter history.
struct SbcDecoder {
    v: [i16; 160],
}

impl Default for SbcDecoder {
    fn default() -> Self {
        Self { v: [0; 160] }
    }
}

impl SbcDecoder {
    fn reset(&mut self) {
        self.v.fill(0);
    }

    fn decode_frame(
        &mut self,
        packet: &[u8],
        out_pcm: &mut [i16; SBC_SAMPLES],
    ) -> Result<usize, String> {
        if packet.len() < 8 || packet[0] != 0xad {
            return Err("invalid OBE_RCU_R5 mSBC frame header".into());
        }
        let mut cursor = 4usize;
        let mut bitpos: u8 = 0x80;

        let mut scale_factors = [0u32; SBC_SUBBANDS];
        for sf in &mut scale_factors {
            let byte = *packet
                .get(cursor)
                .ok_or_else(|| "OBE_RCU_R5 mSBC frame truncated in scale factors".to_string())?;
            if bitpos == 0x80 {
                *sf = u32::from(byte >> 4);
                bitpos = 0x08;
            } else {
                *sf = u32::from(byte & 0x0f);
                cursor += 1;
                bitpos = 0x80;
            }
        }

        let mut bitneed = [0i32; SBC_SUBBANDS];
        let mut max_bitneed: i32 = 0;
        for i in 0..SBC_SUBBANDS {
            if scale_factors[i] != 0 {
                let mut loudness = (scale_factors[i] as i32) - LOUDNESS_8_16KHZ[i];
                if loudness > 0 {
                    loudness /= 2;
                }
                bitneed[i] = loudness;
            } else {
                bitneed[i] = -5;
            }
            if bitneed[i] > max_bitneed {
                max_bitneed = bitneed[i];
            }
        }

        let mut bitcount: i32 = 0;
        let mut slicecount: i32 = 0;
        let mut bitslice: i32 = max_bitneed + 1;
        loop {
            bitslice -= 1;
            bitcount += slicecount;
            slicecount = 0;
            for &need in &bitneed {
                if need > bitslice + 1 && need < bitslice + 16 {
                    slicecount += 1;
                } else if need == bitslice + 1 {
                    slicecount += 2;
                }
            }
            if bitcount + slicecount >= SBC_BITPOOL {
                break;
            }
        }

        let mut bits = [0u32; SBC_SUBBANDS];
        for i in 0..SBC_SUBBANDS {
            if bitneed[i] < bitslice + 2 {
                bits[i] = 0;
            } else {
                let v = (bitneed[i] - bitslice).min(16);
                bits[i] = v as u32;
            }
        }

        for i in 0..SBC_SUBBANDS {
            if bitcount >= SBC_BITPOOL {
                break;
            }
            if bits[i] >= 2 && bits[i] < 16 {
                bits[i] += 1;
                bitcount += 1;
            } else if bitneed[i] == bitslice + 1 && SBC_BITPOOL > bitcount + 1 {
                bits[i] = 2;
                bitcount += 2;
            }
        }
        for i in 0..SBC_SUBBANDS {
            if bitcount >= SBC_BITPOOL {
                break;
            }
            if bits[i] < 16 {
                bits[i] += 1;
                bitcount += 1;
            }
        }

        let mut samples = [[0i16; SBC_SUBBANDS]; SBC_BLOCKS];
        for block in &mut samples {
            for i in 0..SBC_SUBBANDS {
                if bits[i] != 0 {
                    let mut val: u32 = 0;
                    for _ in 0..bits[i] {
                        val <<= 1;
                        let byte = *packet.get(cursor).ok_or_else(|| {
                            "OBE_RCU_R5 mSBC frame truncated in subband samples".to_string()
                        })?;
                        if (byte & bitpos) != 0 {
                            val |= 1;
                        }
                        bitpos >>= 1;
                        if bitpos == 0 {
                            bitpos = 0x80;
                            cursor += 1;
                        }
                    }
                    val = (val << 1) | 1;
                    val <<= scale_factors[i];
                    val = mulshift(val, bits[i]);
                    let centered = (val as i32) - (1i32 << scale_factors[i]);
                    block[i] = centered as i16;
                } else {
                    block[i] = 0;
                }
            }
        }

        for (j, block) in samples.iter().enumerate() {
            let dst = &mut out_pcm[j * SBC_SUBBANDS..(j + 1) * SBC_SUBBANDS];
            self.synth_8(dst, block);
        }
        Ok(SBC_SAMPLES)
    }

    fn synth_8(&mut self, dst: &mut [i16], src: &[i16; SBC_SUBBANDS]) {
        for i in (16..160).rev() {
            self.v[i] = self.v[i - 16];
        }
        for row in 0..16 {
            let base = row * 8;
            let mut t: i32 = 0;
            for k in 0..8 {
                t += i32::from(COSTAB_8[base + k]) * i32::from(src[k]);
            }
            self.v[row] = (t >> 14) as i16;
        }
        for (j, out) in dst.iter_mut().enumerate().take(8) {
            let tbase = j * 10;
            let mut sample: i32 = i32::from(self.v[j]) * i32::from(PROTO_8_80[tbase]);
            sample += i32::from(self.v[j + 24]) * i32::from(PROTO_8_80[tbase + 1]);
            sample += i32::from(self.v[j + 32]) * i32::from(PROTO_8_80[tbase + 2]);
            sample += i32::from(self.v[j + 56]) * i32::from(PROTO_8_80[tbase + 3]);
            sample += i32::from(self.v[j + 64]) * i32::from(PROTO_8_80[tbase + 4]);
            sample += i32::from(self.v[j + 88]) * i32::from(PROTO_8_80[tbase + 5]);
            sample += i32::from(self.v[j + 96]) * i32::from(PROTO_8_80[tbase + 6]);
            sample += i32::from(self.v[j + 120]) * i32::from(PROTO_8_80[tbase + 7]);
            sample += i32::from(self.v[j + 128]) * i32::from(PROTO_8_80[tbase + 8]);
            sample += i32::from(self.v[j + 152]) * i32::from(PROTO_8_80[tbase + 9]);
            sample = -(sample >> 12);
            *out = sample.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16;
        }
    }
}

#[inline]
fn mulshift(val: u32, bits: u32) -> u32 {
    if bits != 1 {
        ((u64::from(val) * u64::from(COOLTABLE[bits as usize])) >> 32) as u32
    } else {
        val
    }
}

#[derive(Default)]
pub(crate) struct VoiceStream {
    active: bool,
    decoder: SbcDecoder,
}

impl VoiceStream {
    pub(crate) fn synchronize(&mut self, active: bool) {
        if self.active != active {
            self.reset();
            self.active = active;
        }
    }

    pub(crate) fn reset(&mut self) {
        self.active = false;
        self.decoder.reset();
    }

    pub(crate) fn feed(&mut self, report: &[u8]) -> Result<Option<Vec<i16>>, String> {
        if !self.active || report.first() != Some(&0x1e) {
            return Ok(None);
        }
        if report.len() != REPORT_BYTES {
            return Err(format!(
                "OBE_RCU_R5 voice report must contain {REPORT_BYTES} bytes, got {}",
                report.len()
            ));
        }
        let mut body = [0u8; BODY_BYTES];
        for chunk in 0..3 {
            decrypt20(
                &report[1 + chunk * BLOCK_BYTES..1 + (chunk + 1) * BLOCK_BYTES],
                &mut body[chunk * BLOCK_BYTES..(chunk + 1) * BLOCK_BYTES],
            );
        }
        let mut packet = [0u8; 64];
        packet[..4].copy_from_slice(&[0xad, 0x31, 0x1c, 0]);
        packet[4..].copy_from_slice(&body);
        let mut samples = [0i16; SBC_SAMPLES];
        let produced = self.decoder.decode_frame(&packet, &mut samples)?;
        if produced != SBC_SAMPLES {
            return Err(format!(
                "OBE_RCU_R5 SBC decoder produced {produced} samples"
            ));
        }
        Ok(Some(samples.to_vec()))
    }
}

fn decrypt20(input: &[u8], output: &mut [u8]) {
    let mut work = [0u8; BLOCK_BYTES];
    work.copy_from_slice(input);
    for j in (1..BLOCK_BYTES).rev() {
        work[PERMUTATION[j]] =
            work[PERMUTATION[j]].wrapping_add(work[PERMUTATION[j - 1]]) ^ (j as u8 ^ 0x32);
    }
    work[0] = work[0].wrapping_sub(0x3e) ^ 0x32;
    output.copy_from_slice(&work);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decrypts_the_known_first_transport_block() {
        let input = [
            0xcc, 0x65, 0x8a, 0x54, 0x61, 0x1c, 0x68, 0x0d, 0x85, 0x2b, 0x5d, 0x31, 0x3c, 0x47,
            0xa3, 0x89, 0xd6, 0x0f, 0x56, 0x69,
        ];
        let mut output = [0u8; BLOCK_BYTES];
        decrypt20(&input, &mut output);
        assert_eq!(
            output,
            [
                0xbc, 0xcc, 0xcc, 0xaa, 0x83, 0xbb, 0xbb, 0xb7, 0xb3, 0xbb, 0xbc, 0xbb, 0x3b, 0xb3,
                0x37, 0x11, 0x3d, 0xde, 0x5d, 0x86,
            ]
        );
    }

    #[test]
    fn decodes_a_captured_report_to_one_sbc_frame() {
        let report = [
            0x1e, 0xcc, 0x65, 0x8a, 0x54, 0x61, 0x1c, 0x68, 0x0d, 0x85, 0x2b, 0x5d, 0x31, 0x3c,
            0x47, 0xa3, 0x89, 0xd6, 0x0f, 0x56, 0x69, 0xc6, 0x98, 0x57, 0xfa, 0x90, 0x8c, 0xff,
            0xc4, 0xd2, 0xfc, 0x93, 0xfb, 0x82, 0x09, 0x88, 0x02, 0x86, 0xfa, 0x89, 0xb9, 0xc7,
            0xf7, 0x9d, 0x00, 0x8d, 0xa1, 0xa3, 0xfe, 0x9c, 0xf3, 0x9c, 0xf2, 0xc1, 0x8a, 0xe4,
            0xa2, 0x9b, 0xe5, 0x9e, 0xe4,
        ];
        let mut stream = VoiceStream::default();
        stream.synchronize(true);
        let samples = stream.feed(&report).unwrap().unwrap();
        assert_eq!(samples.len(), SBC_SAMPLES);
        assert!(samples.iter().any(|sample| *sample != 0));
    }

    #[test]
    fn ignores_reports_outside_an_active_voice_session() {
        let mut stream = VoiceStream::default();
        assert!(stream.feed(&[0x1e; REPORT_BYTES]).unwrap().is_none());
        stream.synchronize(true);
        assert!(stream.feed(&[1; 60]).unwrap().is_none());
    }

    #[test]
    fn per_instance_sbc_decoder_matches_c_reference_and_isolates_streams() {
        unsafe extern "C" {
            fn sbc_decoder_reset();
            fn sbc_decode(
                blocks_per_packet: u8,
                bitpool: u8,
                buffer: *const u8,
                length: u16,
                output: *mut i16,
            ) -> u32;
        }
        let report_a = [
            0x1e, 0xcc, 0x65, 0x8a, 0x54, 0x61, 0x1c, 0x68, 0x0d, 0x85, 0x2b, 0x5d, 0x31, 0x3c,
            0x47, 0xa3, 0x89, 0xd6, 0x0f, 0x56, 0x69, 0xc6, 0x98, 0x57, 0xfa, 0x90, 0x8c, 0xff,
            0xc4, 0xd2, 0xfc, 0x93, 0xfb, 0x82, 0x09, 0x88, 0x02, 0x86, 0xfa, 0x89, 0xb9, 0xc7,
            0xf7, 0x9d, 0x00, 0x8d, 0xa1, 0xa3, 0xfe, 0x9c, 0xf3, 0x9c, 0xf2, 0xc1, 0x8a, 0xe4,
            0xa2, 0x9b, 0xe5, 0x9e, 0xe4,
        ];
        let mut report_b = report_a;
        report_b[10] ^= 0x5a;
        report_b[25] ^= 0xa5;

        // 1. Verify bit-exact parity with the bundled C sbcdec.c implementation.
        let mut body = [0u8; BODY_BYTES];
        for chunk in 0..3 {
            decrypt20(
                &report_a[1 + chunk * BLOCK_BYTES..1 + (chunk + 1) * BLOCK_BYTES],
                &mut body[chunk * BLOCK_BYTES..(chunk + 1) * BLOCK_BYTES],
            );
        }
        let mut packet = [0u8; 64];
        packet[..4].copy_from_slice(&[0xad, 0x31, 0x1c, 0]);
        packet[4..].copy_from_slice(&body);
        let mut c_out_1 = [0i16; SBC_SAMPLES];
        let mut c_out_2 = [0i16; SBC_SAMPLES];
        unsafe {
            sbc_decoder_reset();
            assert_eq!(
                sbc_decode(
                    16,
                    28,
                    packet.as_ptr(),
                    packet.len() as u16,
                    c_out_1.as_mut_ptr()
                ),
                SBC_SAMPLES as u32
            );
            assert_eq!(
                sbc_decode(
                    16,
                    28,
                    packet.as_ptr(),
                    packet.len() as u16,
                    c_out_2.as_mut_ptr()
                ),
                SBC_SAMPLES as u32
            );
        }

        // 2. Interleave a second VoiceStream between frame 1 and frame 2 of stream_a.
        let mut stream_a = VoiceStream::default();
        let mut stream_b = VoiceStream::default();
        stream_a.synchronize(true);
        stream_b.synchronize(true);

        let a1 = stream_a.feed(&report_a).unwrap().unwrap();
        assert_eq!(a1.as_slice(), &c_out_1);

        let _ = stream_b.feed(&report_b).unwrap().unwrap();
        stream_b.reset();

        let a2 = stream_a.feed(&report_a).unwrap().unwrap();
        assert_eq!(
            a2.as_slice(),
            &c_out_2,
            "second stream decode/reset must not disturb first stream synthesis state"
        );
    }
}
