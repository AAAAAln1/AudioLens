import { AudioLensError } from "../errors";
import { buildProbe, type StreamInfo, type VideoProbe } from "./probe";

interface RawStream {
  index: number;
  codec_type: string;
  codec_name?: string;
  disposition?: { attached_pic?: number };
  width?: number;
  height?: number;
  r_frame_rate?: string;
  nb_frames?: string;
  start_time?: string;
  duration?: string;
  channels?: number;
  sample_rate?: string;
}

interface ProbeReport {
  streams?: RawStream[];
  format?: { format_name?: string; start_time?: string; duration?: string };
}

export const PROBE_FIELDS = [
  "stream=index,codec_type,codec_name,width,height,r_frame_rate,nb_frames,start_time,duration,channels,sample_rate",
  "stream_disposition=attached_pic",
  "format=format_name,start_time,duration",
].join(":");

function rate(value?: string): number {
  const [n, d] = (value ?? "").split("/").map(Number);
  return n && d ? n / d : 0;
}

/** 只读取包标志，不解码画面。容器未记录总帧数时也能核对关键帧位置和包数。 */
export function videoPackets(csv: string) {
  const keyframeOrder: number[] = [];
  let frameCount = 0;
  for (const match of csv.matchAll(/^([K_])[D_]/gm)) {
    if (match[1] === "K") keyframeOrder.push(frameCount);
    frameCount++;
  }
  if (!frameCount) throw new AudioLensError("EXTRACT_FAILED", "未读到完整的视频帧");
  return { frameCount, keyframeOrder };
}

export function parseProbe(json: string, packets: () => string): VideoProbe {
  const { streams, format } = JSON.parse(json) as ProbeReport;
  if (!Array.isArray(streams) || !format?.format_name) {
    throw new AudioLensError("DECODE_FAILED", "无法读取视频，请检查文件是否完整");
  }
  const videoStreams: StreamInfo[] = [];
  const audioStreams: StreamInfo[] = [];
  for (const s of streams) {
    const base = {
      index: s.index,
      codec: s.codec_name ?? "",
      start: (Number(s.start_time) || 0) - (Number(format.start_time) || 0),
      duration: Number(s.duration) || 0,
    };
    if (s.codec_type === "video" && !s.disposition?.attached_pic && s.width && s.height) {
      const counts = !videoStreams.length ? videoPackets(packets()) : { frameCount: Number(s.nb_frames) || 0 };
      videoStreams.push({ ...base, width: s.width, height: s.height, frameRate: rate(s.r_frame_rate), ...counts });
    } else if (s.codec_type === "audio") {
      audioStreams.push({ ...base, sampleRate: Number(s.sample_rate) || 0, channels: s.channels ?? 0 });
    }
  }
  return buildProbe({
    container: format.format_name,
    durationSamples: Math.round((Number(format.duration) || 0) * 48000),
    audioStreams,
    videoStreams,
  });
}
