'use client';

import React from 'react';

interface PaginationProps {
  page: number;
  totalPages: number;
  onPage: (page: number) => void;
}

export function Pagination({ page, totalPages, onPage }: PaginationProps) {
  if (totalPages <= 1) return null;

  const windowSize = 5;
  let start = Math.max(1, page - Math.floor(windowSize / 2));
  let end = start + windowSize - 1;
  if (end > totalPages) {
    end = totalPages;
    start = Math.max(1, end - windowSize + 1);
  }

  const pages: number[] = [];
  for (let p = start; p <= end; p++) {
    pages.push(p);
  }

  const btnBase =
    'inline-flex h-8 min-w-8 items-center justify-center rounded-lg border px-2.5 text-xs font-bold transition';
  const btnInactive =
    'border-slate-200 bg-white text-slate-700 hover:border-[#0875f9] hover:text-[#0875f9] disabled:opacity-40 disabled:pointer-events-none';
  const btnActive =
    'border-[#0875f9] bg-[#0875f9] text-white shadow-xs';

  return (
    <nav aria-label="Pagination" className="flex flex-wrap items-center justify-center gap-1.5 pt-2">
      <button
        type="button"
        onClick={() => onPage(1)}
        disabled={page <= 1}
        className={`${btnBase} ${btnInactive}`}
        aria-label="First page"
      >
        «
      </button>
      <button
        type="button"
        onClick={() => onPage(page - 1)}
        disabled={page <= 1}
        className={`${btnBase} ${btnInactive}`}
        aria-label="Previous page"
      >
        Prev
      </button>

      {pages.map((p) => (
        <button
          key={p}
          type="button"
          onClick={() => onPage(p)}
          aria-current={p === page ? 'page' : undefined}
          className={`${btnBase} ${p === page ? btnActive : btnInactive}`}
        >
          {p}
        </button>
      ))}

      <button
        type="button"
        onClick={() => onPage(page + 1)}
        disabled={page >= totalPages}
        className={`${btnBase} ${btnInactive}`}
        aria-label="Next page"
      >
        Next
      </button>
      <button
        type="button"
        onClick={() => onPage(totalPages)}
        disabled={page >= totalPages}
        className={`${btnBase} ${btnInactive}`}
        aria-label="Last page"
      >
        »
      </button>
    </nav>
  );
}
