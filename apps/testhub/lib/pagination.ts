export interface PageParams {
  page: number;
  pageSize: number;
  skip: number;
}

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export function parsePageParams(
  sp: URLSearchParams,
  opts?: { defaultSize?: number; maxSize?: number }
): PageParams {
  const defaultSize = opts?.defaultSize ?? 20;
  const maxSize = opts?.maxSize ?? 100;

  const rawPage = Number.parseInt(sp.get('page') ?? '', 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;

  const rawSize = Number.parseInt(sp.get('pageSize') ?? '', 10);
  let pageSize =
    Number.isFinite(rawSize) && rawSize >= 1 ? Math.floor(rawSize) : defaultSize;
  if (pageSize > maxSize) {
    pageSize = maxSize;
  }

  return {
    page,
    pageSize,
    skip: (page - 1) * pageSize,
  };
}

export function pageMeta(total: number, page: number, pageSize: number): PageMeta {
  const safeTotal = Math.max(0, Math.floor(total));
  const totalPages = Math.max(1, Math.ceil(safeTotal / pageSize));
  return {
    page,
    pageSize,
    total: safeTotal,
    totalPages,
  };
}
