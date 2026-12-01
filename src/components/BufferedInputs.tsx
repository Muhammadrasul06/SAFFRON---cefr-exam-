import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

type FlushFn = () => void;

interface SaveFlushContextValue {
  register: (fn: FlushFn) => () => void;
  flushAll: () => void;
}

const SaveFlushContext = createContext<SaveFlushContextValue | null>(null);

export const SaveFlushProvider: React.FC<{
  children: React.ReactNode;
  onExposeFlushAll?: (flushAll: () => void) => void;
}> = ({ children, onExposeFlushAll }) => {
  const flushersRef = useRef<Set<FlushFn>>(new Set());

  const value = useMemo<SaveFlushContextValue>(
    () => ({
      register: (fn: FlushFn) => {
        flushersRef.current.add(fn);
        return () => {
          flushersRef.current.delete(fn);
        };
      },
      flushAll: () => {
        flushersRef.current.forEach((fn) => {
          try {
            fn();
          } catch {
            // Ignore flusher errors
          }
        });
      },
    }),
    []
  );

  useEffect(() => {
    onExposeFlushAll?.(value.flushAll);
  }, [onExposeFlushAll, value]);

  return (
    <SaveFlushContext.Provider value={value}>
      {children}
    </SaveFlushContext.Provider>
  );
};

export function useRegisterFlusher(flushFn: FlushFn) {
  const ctx = useContext(SaveFlushContext);
  const fnRef = useRef(flushFn);
  fnRef.current = flushFn;

  useEffect(() => {
    if (!ctx) return;
    return ctx.register(() => fnRef.current());
  }, [ctx]);
}

interface BufferedTextInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'value' | 'onChange'
  > {
  value: string;
  onCommit: (nextValue: string) => void;
  debounceMs?: number;
  commitOnEnter?: boolean;
}

export const BufferedTextInput: React.FC<BufferedTextInputProps> = React.memo(
  ({
    value,
    onCommit,
    debounceMs = 280,
    commitOnEnter = false,
    onFocus,
    onBlur,
    onKeyDown,
    ...rest
  }) => {
    const [localValue, setLocalValue] = useState<string>(value);
    const isFocusedRef = useRef(false);
    const dirtyRef = useRef(false);
    const latestLocalRef = useRef(value);
    const lastCommittedRef = useRef(value);
    const timerRef = useRef<number | null>(null);
    const onCommitRef = useRef(onCommit);
    onCommitRef.current = onCommit;

    useEffect(() => {
      if (!isFocusedRef.current && !dirtyRef.current && value !== latestLocalRef.current) {
        latestLocalRef.current = value;
        lastCommittedRef.current = value;
        setLocalValue(value);
      }
    }, [value]);

    const flush = useCallback(() => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (!dirtyRef.current) return;
      dirtyRef.current = false;
      const next = latestLocalRef.current;
      if (next !== lastCommittedRef.current) {
        lastCommittedRef.current = next;
        onCommitRef.current(next);
      }
    }, []);

    useRegisterFlusher(flush);

    useEffect(() => {
      return () => {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        if (dirtyRef.current) {
          dirtyRef.current = false;
          const next = latestLocalRef.current;
          if (next !== lastCommittedRef.current) {
            lastCommittedRef.current = next;
            onCommitRef.current(next);
          }
        }
      };
    }, []);

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const next = e.target.value;
      latestLocalRef.current = next;
      dirtyRef.current = true;
      setLocalValue(next);

      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (!dirtyRef.current) return;
        dirtyRef.current = false;
        const val = latestLocalRef.current;
        if (val !== lastCommittedRef.current) {
          lastCommittedRef.current = val;
          onCommitRef.current(val);
        }
      }, debounceMs);
    };

    return (
      <input
        {...rest}
        value={localValue}
        onChange={handleChange}
        onFocus={(e) => {
          isFocusedRef.current = true;
          onFocus?.(e);
        }}
        onBlur={(e) => {
          isFocusedRef.current = false;
          flush();
          onBlur?.(e);
        }}
        onKeyDown={(e) => {
          if (commitOnEnter && e.key === 'Enter') {
            flush();
          }
          onKeyDown?.(e);
        }}
      />
    );
  }
);

interface BufferedNumberInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'value' | 'onChange' | 'type'
  > {
  value: number;
  min?: number;
  max?: number;
  fallback?: number;
  onCommit: (nextValue: number) => void;
  debounceMs?: number;
}

export const BufferedNumberInput: React.FC<BufferedNumberInputProps> =
  React.memo(
    ({
      value,
      min,
      max,
      fallback,
      onCommit,
      debounceMs = 280,
      onFocus,
      onBlur,
      onKeyDown,
      ...rest
    }) => {
      const [localStr, setLocalStr] = useState<string>(String(value));
      const isFocusedRef = useRef(false);
      const dirtyRef = useRef(false);
      const latestStrRef = useRef<string>(String(value));
      const lastCommittedRef = useRef<number>(value);
      const timerRef = useRef<number | null>(null);
      const onCommitRef = useRef(onCommit);
      onCommitRef.current = onCommit;

      const clamp = useCallback(
        (raw: string): number => {
          const parsed = Number(raw);
          let num = Number.isFinite(parsed) && raw.trim() !== '' ? parsed : (fallback ?? min ?? 0);
          if (typeof min === 'number') num = Math.max(min, num);
          if (typeof max === 'number') num = Math.min(max, num);
          return num;
        },
        [min, max, fallback]
      );

      useEffect(() => {
        if (!isFocusedRef.current && !dirtyRef.current && value !== lastCommittedRef.current) {
          const str = String(value);
          latestStrRef.current = str;
          lastCommittedRef.current = value;
          setLocalStr(str);
        }
      }, [value]);

      const flush = useCallback(
        (syncDisplay: boolean) => {
          if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          if (!dirtyRef.current) return;
          dirtyRef.current = false;
          const nextNum = clamp(latestStrRef.current);
          if (syncDisplay) {
            const normalizedStr = String(nextNum);
            latestStrRef.current = normalizedStr;
            setLocalStr(normalizedStr);
          }
          if (nextNum !== lastCommittedRef.current) {
            lastCommittedRef.current = nextNum;
            onCommitRef.current(nextNum);
          }
        },
        [clamp]
      );

      useRegisterFlusher(() => flush(false));

      useEffect(() => {
        return () => {
          if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          if (dirtyRef.current) {
            dirtyRef.current = false;
            const nextNum = clamp(latestStrRef.current);
            if (nextNum !== lastCommittedRef.current) {
              lastCommittedRef.current = nextNum;
              onCommitRef.current(nextNum);
            }
          }
        };
      }, [clamp]);

      const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const nextStr = e.target.value;
        latestStrRef.current = nextStr;
        dirtyRef.current = true;
        setLocalStr(nextStr);

        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          flush(false);
        }, debounceMs);
      };

      return (
        <input
          {...rest}
          type="number"
          min={min}
          max={max}
          value={localStr}
          onChange={handleChange}
          onFocus={(e) => {
            isFocusedRef.current = true;
            onFocus?.(e);
          }}
          onBlur={(e) => {
            isFocusedRef.current = false;
            flush(true);
            onBlur?.(e);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              flush(true);
            }
            onKeyDown?.(e);
          }}
        />
      );
    }
  );
