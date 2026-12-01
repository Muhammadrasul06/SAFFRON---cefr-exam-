import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  FileText,
  AlertCircle,
  ScrollText,
  Square,
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { PageRole } from '../types/exam';
import { pdfjsLib } from '../utils/api';
import { resolveMediaUrl } from '../lib/firestoreStore';

interface PdfViewerProps {
  url: string;
  examId?: string;
  fileId?: string;
  currentPage: number;
  onPageChange: (page: number) => void;
  onTotalPagesLoaded?: (totalPages: number) => void;
  allowedPages?: number[];
  continuousScroll?: boolean;
  allowModeToggle?: boolean;
  className?: string;
  showPageStrip?: boolean;
  pageBadges?: Record<number, PageRole>;
}

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  containerWidth: number;
  zoom: number;
  showPageHeader: boolean;
  onVisible?: (pageNumber: number) => void;
  registerRef?: (pageNumber: number, el: HTMLDivElement | null) => void;
}

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = React.memo(({
  pdfDoc,
  pageNumber,
  containerWidth,
  zoom,
  showPageHeader,
  onVisible,
  registerRef,
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null);
  const [hasBeenNearViewport, setHasBeenNearViewport] = useState(false);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    registerRef?.(pageNumber, wrapperRef.current);
    return () => registerRef?.(pageNumber, null);
  }, [pageNumber, registerRef]);

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setHasBeenNearViewport(true);
            if (entry.intersectionRatio >= 0.35) {
              onVisible?.(pageNumber);
            }
          }
        }
      },
      { rootMargin: '600px 0px', threshold: [0.05, 0.35, 0.65] }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [pageNumber, onVisible]);

  useEffect(() => {
    if (!hasBeenNearViewport || !canvasRef.current || containerWidth <= 0) return;
    let cancelled = false;

    if (renderTaskRef.current) {
      try {
        renderTaskRef.current.cancel();
      } catch {
        // Ignore
      }
    }

    pdfDoc
      .getPage(pageNumber)
      .then((page) => {
        if (cancelled || !canvasRef.current) return;

        const targetBaseWidth = Math.max(280, containerWidth - 40);
        const unscaled = page.getViewport({ scale: 1 });
        const fitScale = targetBaseWidth / unscaled.width;
        const targetScale = fitScale * zoom;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: targetScale * dpr });

        const canvas = canvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;

        const task = page.render({
          canvasContext: ctx,
          viewport,
          canvas,
        });
        renderTaskRef.current = task;
        return task.promise.then(() => {
          if (!cancelled) setRendered(true);
        });
      })
      .catch((err) => {
        if (cancelled) return;
        if (err?.name !== 'RenderingCancelledException') {
          // Non-fatal render cancel
        }
      });

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // Ignore
        }
      }
    };
  }, [pdfDoc, pageNumber, containerWidth, zoom, hasBeenNearViewport]);

  return (
    <div
      ref={wrapperRef}
      data-pdf-page={pageNumber}
      className="flex flex-col items-center w-full"
    >
      {showPageHeader && (
        <div className="w-full max-w-full flex items-center justify-between text-[11px] font-mono text-neutral-500 mb-1.5 px-1 tabular-nums">
          <span>Original Page {pageNumber}</span>
          {!rendered && <span>Rendering...</span>}
        </div>
      )}
      <canvas
        ref={canvasRef}
        className="bg-white shadow-sm border border-neutral-200 rounded-sm block min-h-[260px]"
      />
    </div>
  );
});

export const PdfViewer: React.FC<PdfViewerProps> = React.memo(({
  url,
  examId,
  fileId,
  currentPage,
  onPageChange,
  onTotalPagesLoaded,
  allowedPages,
  continuousScroll = false,
  allowModeToggle = false,
  className = '',
  showPageStrip = false,
  pageBadges,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const isProgrammaticScroll = useRef(false);

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [totalPages, setTotalPages] = useState<number>(0);
  const [containerWidth, setContainerWidth] = useState<number>(720);
  const [zoom, setZoom] = useState<number>(1.0);
  const [scrollMode, setScrollMode] = useState<boolean>(continuousScroll);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setScrollMode(continuousScroll);
  }, [continuousScroll]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth || 720);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setContainerWidth(entry.contentRect.width);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    let loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;

    resolveMediaUrl(url, { examId, fileId, mimeType: 'application/pdf' })
      .then((resolvedUrl) => {
        if (cancelled) return null;
        loadingTask = pdfjsLib.getDocument({ url: resolvedUrl });
        return loadingTask.promise;
      })
      .then((doc) => {
        if (!doc || cancelled) {
          loadingTask?.destroy().catch(() => {});
          return;
        }
        setPdfDoc(doc);
        setTotalPages(doc.numPages);
        onTotalPagesLoaded?.(doc.numPages);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Unable to render PDF document.');
        setLoading(false);
      });

    return () => {
      cancelled = true;
      loadingTask?.destroy().catch(() => {});
    };
  }, [url, examId, fileId]);

  const onPageChangeRef = useRef(onPageChange);
  onPageChangeRef.current = onPageChange;
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;

  const allowedPagesKey = allowedPages ? allowedPages.join(',') : '';

  // Strictly enforce allowedPages when specified (Answer Key & Excluded pages can NEVER enter visiblePages)
  const visiblePages = useMemo(() => {
    if (allowedPages) {
      return Array.from(new Set(allowedPages)).filter(
        (p) => Number.isInteger(p) && p >= 1 && (totalPages === 0 || p <= totalPages)
      );
    }
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }, [allowedPagesKey, totalPages]);

  const visiblePagesRef = useRef(visiblePages);
  visiblePagesRef.current = visiblePages;

  const activeIndex = useMemo(() => {
    if (visiblePages.length === 0) return 0;
    const idx = visiblePages.indexOf(currentPage);
    return idx >= 0 ? idx : 0;
  }, [visiblePages, currentPage]);

  const activePageNumber = visiblePages[activeIndex] ?? visiblePages[0] ?? 1;

  // Ensure currentPage always stays inside visiblePages
  useEffect(() => {
    if (visiblePages.length > 0 && !visiblePages.includes(currentPage)) {
      onPageChangeRef.current(visiblePages[0]);
    }
  }, [visiblePages, currentPage]);

  const jumpToPage = useCallback((targetPage: number) => {
    if (!visiblePagesRef.current.includes(targetPage)) return;
    onPageChangeRef.current(targetPage);
    if (scrollMode) {
      const el = pageRefs.current.get(targetPage);
      if (el) {
        isProgrammaticScroll.current = true;
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        window.setTimeout(() => {
          isProgrammaticScroll.current = false;
        }, 450);
      }
    }
  }, [scrollMode]);

  const registerPageRef = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    if (el) pageRefs.current.set(pageNum, el);
    else pageRefs.current.delete(pageNum);
  }, []);

  const handleVisibleFromScroll = useCallback((pageNum: number) => {
    if (isProgrammaticScroll.current) return;
    if (visiblePagesRef.current.includes(pageNum) && pageNum !== currentPageRef.current) {
      onPageChangeRef.current(pageNum);
    }
  }, []);

  return (
    <div className={`flex flex-col bg-neutral-100 border border-neutral-200 rounded-lg overflow-hidden ${className}`}>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 bg-white border-b border-neutral-200 text-xs shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <FileText className="w-4 h-4 text-amber-600 shrink-0" />
          <span className="font-medium text-neutral-700 tabular-nums whitespace-nowrap">
            {visiblePages.length === 0
              ? 'No visible pages'
              : allowedPages
              ? `Page ${activeIndex + 1} of ${visiblePages.length} (Doc p.${activePageNumber})`
              : `Page ${activePageNumber} of ${totalPages || '—'}`}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              if (activeIndex > 0) jumpToPage(visiblePages[activeIndex - 1]);
            }}
            disabled={activeIndex <= 0}
            aria-label="Previous page"
            className="p-1.5 rounded border border-neutral-200 text-neutral-700 hover:bg-neutral-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>

          <select
            value={activePageNumber}
            onChange={(e) => jumpToPage(Number(e.target.value))}
            aria-label="Select visible page"
            disabled={visiblePages.length === 0}
            className="px-2 py-1 border border-neutral-200 rounded text-xs font-mono tabular-nums text-neutral-800 bg-white focus:outline-none focus:border-amber-600"
          >
            {visiblePages.map((p, idx) => (
              <option key={p} value={p}>
                {allowedPages ? `${idx + 1} (p.${p})` : `p.${p}`}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => {
              if (activeIndex < visiblePages.length - 1) {
                jumpToPage(visiblePages[activeIndex + 1]);
              }
            }}
            disabled={activeIndex >= visiblePages.length - 1}
            aria-label="Next page"
            className="p-1.5 rounded border border-neutral-200 text-neutral-700 hover:bg-neutral-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {allowModeToggle && (
            <button
              type="button"
              onClick={() => setScrollMode((v) => !v)}
              title={scrollMode ? 'Switch to single page view' : 'Switch to continuous scroll'}
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-neutral-200 text-neutral-700 hover:bg-neutral-50 text-[11px] font-medium whitespace-nowrap"
            >
              {scrollMode ? <ScrollText className="w-3.5 h-3.5 text-amber-600" /> : <Square className="w-3.5 h-3.5" />}
              <span>{scrollMode ? 'Scroll' : 'Single'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
            aria-label="Zoom out"
            className="p-1.5 rounded border border-neutral-200 text-neutral-700 hover:bg-neutral-50 transition-colors"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="w-11 text-center font-mono tabular-nums text-neutral-600">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(2.0, Number((z + 0.15).toFixed(2))))}
            aria-label="Zoom in"
            className="p-1.5 rounded border border-neutral-200 text-neutral-700 hover:bg-neutral-50 transition-colors"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Optional Visual Page Selector Strip */}
      {showPageStrip && visiblePages.length > 0 && (
        <div className="flex items-center gap-1.5 px-3 py-2 bg-neutral-50 border-b border-neutral-200 overflow-x-auto shrink-0">
          {visiblePages.map((p) => {
            const role = pageBadges?.[p];
            const isCurrent = p === activePageNumber;
            let roleStyle = 'bg-white border-neutral-200 text-neutral-700 hover:border-neutral-400';
            let roleTag = '';
            if (role === 'listening') {
              roleStyle = 'bg-amber-50 border-amber-400 text-amber-900';
              roleTag = 'L';
            } else if (role === 'reading') {
              roleStyle = 'bg-sky-50 border-sky-400 text-sky-900';
              roleTag = 'R';
            } else if (role === 'answerKey') {
              roleStyle = 'bg-emerald-50 border-emerald-400 text-emerald-900';
              roleTag = 'K';
            } else if (role === 'excluded') {
              roleStyle = 'bg-neutral-100 border-neutral-200 text-neutral-400 line-through';
              roleTag = '×';
            }

            return (
              <button
                key={p}
                type="button"
                onClick={() => jumpToPage(p)}
                className={`px-2.5 py-1 rounded border text-xs font-mono tabular-nums shrink-0 transition-colors flex items-center gap-1 ${roleStyle} ${
                  isCurrent ? 'ring-2 ring-amber-600 ring-offset-1 font-semibold' : ''
                }`}
              >
                <span>p.{p}</span>
                {roleTag && <span className="text-[10px] font-bold opacity-80">{roleTag}</span>}
              </button>
            );
          })}
        </div>
      )}

      {/* Canvas Viewport */}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col items-center gap-6"
      >
        {loading && (
          <div className="flex flex-col items-center justify-center py-24 text-neutral-500 text-sm">
            <div className="w-6 h-6 border-2 border-neutral-300 border-t-amber-600 rounded-full animate-spin mb-3" />
            <span>Loading PDF document...</span>
          </div>
        )}

        {error && !loading && (
          <div className="flex items-center gap-2.5 px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm my-12">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {!loading && !error && visiblePages.length === 0 && (
          <div className="py-20 text-center text-sm text-neutral-500">
            No pages have been assigned to this section yet.
          </div>
        )}

        {!loading && !error && pdfDoc && visiblePages.length > 0 && (
          scrollMode ? (
            visiblePages.map((p) => (
              <PdfPageCanvas
                key={p}
                pdfDoc={pdfDoc}
                pageNumber={p}
                containerWidth={containerWidth}
                zoom={zoom}
                showPageHeader
                onVisible={handleVisibleFromScroll}
                registerRef={registerPageRef}
              />
            ))
          ) : (
            <PdfPageCanvas
              key={activePageNumber}
              pdfDoc={pdfDoc}
              pageNumber={activePageNumber}
              containerWidth={containerWidth}
              zoom={zoom}
              showPageHeader={Boolean(allowedPages)}
            />
          )
        )}
      </div>
    </div>
  );
});
