/**
 * Response helpers shared by the mock's area modules. A handler returns
 * `{ status, body, headers }`; the server writes it.
 */

export function ok(body, status = 200, headers = {}) {
  return { status, body, headers };
}

export function noContent() {
  return { status: 204 };
}

/** The service's error body carries `message` and `typeKey`. */
export function error(status, message, typeKey = "VssServiceException") {
  return { status, body: { $id: "1", innerException: null, message, typeName: `Microsoft.VisualStudio.Services.WebApi.${typeKey}`, typeKey, errorCode: 0, eventId: 3000 } };
}

export function notFound(message) {
  return error(404, message, "NotFoundException");
}

export function badRequest(message) {
  return error(400, message, "ArgumentException");
}

/**
 * A list response, `{ count, value }`, paged as the route documents.
 *
 * - `$top` and `$skip` from the request slice the list when the route takes them.
 * - When the test has asked the mock to paginate this area (`/__mock/paginate`)
 *   and the route takes `continuationToken`, the mock serves `pageSize` items
 *   and an `x-ms-continuationtoken` header until the list is exhausted. The
 *   token is the offset of the next item, as the projects reference describes
 *   its `continuationToken` ("how many projects already been fetched").
 */
export function list(ctx, items) {
  const paging = ctx.route.paging ?? {};
  let out = items;
  const headers = {};
  const top = ctx.query.get("$top");
  const skip = ctx.query.get("$skip");
  if (paging.topSkip && (top !== null || skip !== null)) {
    const s = Number(skip ?? 0);
    const t = top === null ? out.length : Number(top);
    out = out.slice(s, s + t);
  } else if (paging.continuation && ctx.pageSize > 0) {
    const from = Number(ctx.query.get("continuationToken") ?? 0);
    const t = top === null ? ctx.pageSize : Math.min(Number(top), ctx.pageSize);
    out = items.slice(from, from + t);
    if (from + t < items.length) headers["x-ms-continuationtoken"] = String(from + t);
  }
  return { status: 200, body: { count: out.length, value: out }, headers };
}
