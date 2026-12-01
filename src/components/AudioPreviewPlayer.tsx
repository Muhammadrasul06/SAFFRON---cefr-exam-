import React, { useEffect, useRef, useState } from 'react';
import { Play, Pause, Volume2, RotateCcw, AlertCircle } from 'lucide-react';
import { formatDuration } from '../utils/examUtils';
import { resolveMediaUrl } from '../lib/firestoreStore';

interface AudioPreviewPlayerProps {
  src: string;
  examId?: string;
  fileId?: string;
  label?: string;
  segmentStart?: number;
  segmentEnd?: number;
  compact?: boolean;
  onTimeCapture?: (currentSeconds: number) => void;
  onMetadataReady?: (durationSeconds: number, playable: boolean) => void;
}

export const AudioPreviewPlayer: React.FC<AudioPreviewPlayerProps> = React.memo(({
  src,
  examId,
  fileId,
  label,
  segmentStart,
  segmentEnd,
  compact = false,
  onTimeCapture,
  onMetadataReady,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const onMetadataReadyRef = useRef(onMetadataReady);
  onMetadataReadyRef.current = onMetadataReady;
  const [resolvedSrc, setResolvedSrc] = useState<string>(src);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(segmentStart ?? 0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const hasSegment =
    typeof segmentStart === 'number' &&
    typeof segmentEnd === 'number' &&
    segmentEnd > segmentStart;

  useEffect(() => {
    let cancelled = false;
    setIsPlaying(false);
    setError(null);
    setCurrentTime(segmentStart ?? 0);
    setResolvedSrc(src);

    resolveMediaUrl(src, { examId, fileId })
      .then((nextUrl) => {
        if (!cancelled && nextUrl) {
          setResolvedSrc(nextUrl);
          if (nextUrl !== src) setError(null);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [src, examId, fileId, segmentStart, segmentEnd]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const handleLoaded = () => {
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
      setDuration(dur);
      onMetadataReadyRef.current?.(Math.round(dur), dur > 0);
      if (hasSegment && segmentStart !== undefined) {
        audio.currentTime = segmentStart;
        setCurrentTime(segmentStart);
      }
    };

    const handleTimeUpdate = () => {
      setCurrentTime(audio.currentTime);
      if (hasSegment && segmentEnd !== undefined && audio.currentTime >= segmentEnd) {
        audio.pause();
        setIsPlaying(false);
      }
    };

    const handleEnded = () => {
      setIsPlaying(false);
    };

    const handleError = () => {
      setError('Audio file could not be decoded by browser.');
      setIsPlaying(false);
      onMetadataReadyRef.current?.(0, false);
    };

    audio.addEventListener('loadedmetadata', handleLoaded);
    audio.addEventListener('timeupdate', handleTimeUpdate);
    audio.addEventListener('ended', handleEnded);
    audio.addEventListener('error', handleError);

    return () => {
      audio.removeEventListener('loadedmetadata', handleLoaded);
      audio.removeEventListener('timeupdate', handleTimeUpdate);
      audio.removeEventListener('ended', handleEnded);
      audio.removeEventListener('error', handleError);
    };
  }, [resolvedSrc, hasSegment, segmentStart, segmentEnd]);

  const togglePlay = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    setError(null);

    if (isPlaying) {
      audio.pause();
      setIsPlaying(false);
      return;
    }

    if (hasSegment && segmentStart !== undefined && segmentEnd !== undefined) {
      if (audio.currentTime < segmentStart || audio.currentTime >= segmentEnd) {
        audio.currentTime = segmentStart;
      }
    }

    try {
      await audio.play();
      setIsPlaying(true);
    } catch {
      setError('Playback blocked or unsupported audio format.');
      setIsPlaying(false);
    }
  };

  const resetToStart = () => {
    const audio = audioRef.current;
    if (!audio) return;
    const startAt = hasSegment && segmentStart !== undefined ? segmentStart : 0;
    audio.currentTime = startAt;
    setCurrentTime(startAt);
  };

  const rangeStart = hasSegment && segmentStart !== undefined ? segmentStart : 0;
  const rangeEnd = hasSegment && segmentEnd !== undefined ? Math.min(duration || segmentEnd, segmentEnd) : duration;
  const span = Math.max(1, rangeEnd - rangeStart);
  const progressValue = Math.max(0, Math.min(span, currentTime - rangeStart));

  return (
    <div
      className={`flex flex-col gap-1.5 ${
        compact ? 'py-1.5' : 'p-3 bg-neutral-50 border border-neutral-200 rounded-lg'
      }`}
    >
      <audio ref={audioRef} src={resolvedSrc} preload="metadata" />

      {error ? (
        <div className="flex items-center gap-2 text-xs text-red-600">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      ) : (
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={togglePlay}
            aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
            className="w-8 h-8 rounded-md bg-neutral-900 text-white hover:bg-neutral-800 flex items-center justify-center shrink-0 transition-colors"
          >
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
          </button>

          <button
            type="button"
            onClick={resetToStart}
            aria-label="Restart audio"
            className="p-1.5 rounded text-neutral-500 hover:text-neutral-900 hover:bg-neutral-200/60 transition-colors shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>

          <div className="flex-1 min-w-0 flex flex-col gap-1">
            {label && (
              <div className="flex items-center justify-between text-[11px] text-neutral-600">
                <span className="truncate font-medium">{label}</span>
                {hasSegment && (
                  <span className="font-mono tabular-nums text-neutral-500 shrink-0 ml-2">
                    Segment {formatDuration(rangeStart)}–{formatDuration(rangeEnd)}
                  </span>
                )}
              </div>
            )}
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={0}
                max={span}
                step={0.1}
                value={progressValue}
                onChange={(e) => {
                  const audio = audioRef.current;
                  if (!audio) return;
                  const target = rangeStart + Number(e.target.value);
                  audio.currentTime = target;
                  setCurrentTime(target);
                }}
                aria-label="Audio playback position"
                className="flex-1 accent-amber-600 h-1.5 bg-neutral-200 rounded-lg cursor-pointer"
              />
              <span className="text-[11px] font-mono tabular-nums text-neutral-600 whitespace-nowrap shrink-0">
                {formatDuration(currentTime)} / {formatDuration(rangeEnd || duration)}
              </span>
            </div>
          </div>

          {onTimeCapture && (
            <button
              type="button"
              onClick={() => onTimeCapture(Math.floor(currentTime))}
              className="px-2 py-1 text-[11px] font-medium border border-neutral-300 bg-white rounded hover:bg-neutral-50 text-neutral-700 whitespace-nowrap shrink-0"
            >
              Use {formatDuration(currentTime)}
            </button>
          )}

          {!compact && !onTimeCapture && (
            <Volume2 className="w-4 h-4 text-neutral-400 shrink-0" />
          )}
        </div>
      )}
    </div>
  );
});
