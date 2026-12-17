import { useEffect, useRef, useState } from 'react';
import type { WorkItem } from '@workbench/shared';

export function Waveform({
  src,
  size,
  ms,
  set,
  disabled,
  onDuration,
}: {
  src: string;
  size?: number;
  ms: number;
  set: (n: number) => void;
  disabled: boolean;
  onDuration: (n: number) => void;
}) {
  const player = useRef<HTMLAudioElement>(null),
    canvas = useRef<HTMLCanvasElement>(null);
  const [duration, limit] = useState(0),
    [speed, rate] = useState(1),
    [status, show] = useState('读取波形…'),
    [zoom, scale] = useState(false);
  const [peaks, draw] = useState<number[]>([]);
  const until = useRef(0);
  useEffect(() => {
    if (size === undefined || size > 32 * 1024 * 1024) {
      show('长音频使用流式试听，请用进度条定位');
      return;
    }
    const ac = new AbortController();
    (async () => {
      const response = await fetch(src, { signal: ac.signal });
      if (!response.ok) throw Error();
      const buf = await response.arrayBuffer();
      if (ac.signal.aborted) return;
      const parsed = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(buf);
      if (ac.signal.aborted) return;
      const samples = parsed.getChannelData(0),
        step = Math.max(1, Math.ceil(samples.length / 2400)),
        data: number[] = [];
      for (let i = 0; i < samples.length; i += step) {
        let peak = 0;
        for (let j = i; j < Math.min(i + step, samples.length); j++)
          peak = Math.max(peak, Math.abs(samples[j]!));
        data.push(peak);
      }
      draw(data);
      show('');
    })().catch(() => {
      if (!ac.signal.aborted) show('未能绘制波形，可使用播放器和毫秒输入框');
    });
    return () => ac.abort();
  }, [src, size]);
  const width = zoom ? Math.min(6000, duration) : duration,
    start = Math.max(0, Math.min(ms - width / 2, duration - width));
  useEffect(() => {
    const c = canvas.current,
      ctx = c?.getContext('2d');
    if (!ctx || !c || !duration) return;
    ctx.clearRect(0, 0, c.width, c.height);
    for (let i = 0; i < c.width; i += 3) {
      const pos = start + (width * i) / c.width;
      ctx.fillStyle = pos < ms ? '#68cab3' : '#7284a0';
      const h = Math.max(
        2,
        Math.sqrt(peaks[Math.floor((pos / duration) * peaks.length)] ?? 0) * 134,
      );
      ctx.fillRect(i, (c.height - h) / 2, 2, h);
    }
    ctx.fillStyle = '#ffd792';
    ctx.fillRect(((ms - start) / Math.max(1, width)) * c.width - 1, 0, 3, c.height);
  }, [duration, ms, start, width, peaks]);
  function play(a: number, b: number) {
    const p = player.current;
    if (!p) return;
    p.pause();
    p.currentTime = Math.max(0, a) / 1000;
    p.playbackRate = speed;
    until.current = b;
    void p.play().catch(() => show('播放失败，请检查媒体格式'));
  }
  useEffect(() => {
    let frame = 0;
    const p = player.current!;
    function update() {
      if (until.current && p.currentTime * 1000 >= until.current) {
        p.pause();
        until.current = 0;
      }
      if (!p.paused) frame = requestAnimationFrame(update);
    }
    p.addEventListener('play', update);
    return () => {
      p.removeEventListener('play', update);
      cancelAnimationFrame(frame);
      p.pause();
    };
  }, []);
  return (
    <div className="studio-wave">
      <audio
        src={src}
        ref={player}
        controls
        preload="metadata"
        onLoadedMetadata={(e) => {
          const d = Math.round(e.currentTarget.duration * 1000);
          if (Number.isFinite(d)) {
            limit(d);
            onDuration(d);
          }
        }}
        onPointerDown={() => {
          until.current = 0;
        }}
        onError={() => show('无法播放此素材')}
      />
      <canvas
        ref={canvas}
        width={960}
        height={150}
        aria-label="点击波形设置切分点"
        onClick={(e) => {
          if (disabled || !duration) return;
          const r = e.currentTarget.getBoundingClientRect();
          set(Math.round(start + (width * (e.clientX - r.left)) / r.width));
        }}
      />
      <div className="studio-row">
        <small>{(start / 1000).toFixed(3)} s</small>
        <strong>{(ms / 1000).toFixed(3)} s</strong>
        <small>{((start + width) / 1000).toFixed(3)} s</small>
      </div>
      {status && <small>{status}</small>}
      <div className="studio-row left">
        <button
          type="button"
          className="button"
          disabled={!duration || ms <= 0}
          onClick={() => play(ms - 2000, ms)}
        >
          试听前段
        </button>
        <button
          type="button"
          className="button"
          disabled={!duration || ms >= duration}
          onClick={() => play(ms, ms + 2000)}
        >
          试听后段
        </button>
        <button type="button" className="button" onClick={() => scale(!zoom)}>
          {zoom ? '完整波形' : '局部放大'}
        </button>
        <select
          aria-label="播放速度"
          value={speed}
          onChange={(e) => {
            rate(+e.target.value);
            player.current!.playbackRate = +e.target.value;
          }}
        >
          {[0.5, 0.75, 1, 1.25, 1.5].map((n) => (
            <option key={n} value={n}>
              {n} ×
            </option>
          ))}
        </select>
      </div>
      <div className="studio-row left">
        <button
          className="button"
          disabled={disabled}
          onClick={() => set(Math.round((player.current?.currentTime ?? 0) * 1000))}
        >
          取播放位置
        </button>
        <button className="button" disabled={disabled} onClick={() => set(Math.max(0, ms - 10))}>
          −10
        </button>
        <label>
          切分点（毫秒）
          <input
            type="number"
            min={0}
            max={duration || undefined}
            disabled={disabled}
            step={1}
            value={ms}
            onChange={(e) => set(+e.target.value)}
          />
        </label>
        <button
          className="button"
          disabled={disabled}
          onClick={() => set(Math.min(duration || Infinity, ms + 10))}
        >
          +10
        </button>
      </div>
      {duration > 0 && ms > duration && <p role="alert">位置超过音频长度</p>}
    </div>
  );
}

// Opaque origin, no network or page privileges. Only the host can confirm a decision.
export function ToolFrame({
  html,
  item,
  save,
}: {
  html: string;
  item: WorkItem;
  save: (v: unknown) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null),
    sent = useRef(false);
  useEffect(() => {
    const receive = (e: MessageEvent) => {
      if (
        e.source !== frame.current?.contentWindow ||
        e.origin !== 'null' ||
        e.data?.type !== 'workbench:draft'
      )
        return;
      try {
        const json = JSON.stringify(e.data.value);
        if (json.length < 64000) save(JSON.parse(json));
      } catch {}
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [save]);
  return (
    <iframe
      title="项目协作工具"
      ref={frame}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; form-action 'none'; base-uri 'none'; frame-src 'none'\">" +
        html
      }
      onLoad={() => {
        if (sent.current) return;
        sent.current = true;
        frame.current?.contentWindow?.postMessage({ type: 'workbench:item', item }, '*');
      }}
    />
  );
}
