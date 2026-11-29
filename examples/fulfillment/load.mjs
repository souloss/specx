import { readFile } from "node:fs/promises";

const origin = new URL(process.env.SPECX_DEMO_ORIGIN || "http://127.0.0.1:5173").origin;
const workspace = process.env.SPECX_DEMO_WORKSPACE || "default";
const password = process.env.SPECX_PASSWORD || (process.env.SPECX_PASSWORD_FILE && (await readFile(process.env.SPECX_PASSWORD_FILE, "utf8")).trim());
if (!password) throw new Error("Set SPECX_PASSWORD_FILE or SPECX_PASSWORD.");
const login = await fetch(origin + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ password }),
  redirect: "error",
});
if (!login.ok) throw new Error("Login failed: HTTP " + login.status);
const cookie = login.headers
  .getSetCookie()
  .map((line) => line.split(";")[0])
  .join("; ");
async function api(path, method = "GET", body, headers = {}) {
  const response = await fetch(origin + "/api/specx/" + path, {
    method,
    redirect: "error",
    headers: { cookie, "x-specx-workspace-id": workspace, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(method + " " + path + ": " + response.status + " " + (await response.text()));
  return response.json();
}
const catalog = await api("catalog");
async function ensure(collection, input) {
  const existing = catalog[collection].find((item) => item.id === input.id);
  if (existing) return existing;
  return api(collection, "POST", input, { "idempotency-key": "create-" + input.id });
}
const root = "demo-fulfillment";
for (const [id, name, parentId] of [
  [root, "全渠道履约", null],
  [root + "-trade", "交易域", root],
  [root + "-ops", "履约域", root],
])
  await ensure("groups", { id, name, parentId });
for (const [slug, name, color] of [
  ["core", "核心交易", "#2563eb"],
  ["stock", "多仓库存", "#0f766e"],
  ["delivery", "物流协同", "#a16207"],
]) {
  await ensure("tags", { id: root + "-" + slug, name, color });
}
for (const [slug, name, group, description, tags] of [
  ["orders", "订单中心", "trade", "从结算、幂等建单到分仓交接与取消补偿。", ["core", "delivery"]],
  ["inventory", "库存服务", "ops", "按仓库查看可售量、管理预留和超时释放。", ["core", "stock"]],
  ["dispatch", "仓配台", "ops", "拆包、波次交接与承运商回执核对。", ["delivery", "stock"]],
])
  await ensure("services", { id: root + "-" + slug, slug: root + "-" + slug, groupId: root + "-" + group, name, description, tagIds: tags.map((item) => root + "-" + item) });

async function loadSpec(service, kind, file, title, previous) {
  const id = root + "-" + service + "-" + kind;
  const content = await readFile(new URL(file, import.meta.url), "utf8");
  let spec = await ensure("specifications", { id, title, kind, serviceId: root + "-" + service, content: previous ?? content });
  if (spec.serviceId !== root + "-" + service || spec.kind !== kind) throw new Error("Unexpected specification at " + id);
  if (previous && spec.version === 1 && spec.title === title && spec.content === previous) {
    spec = await api("specifications/" + id, "PUT", { title, content }, { "if-match": spec.etag });
  }
  return spec;
}
await loadSpec("orders", "markdown", "orders.md", "订单履约约定", "# 订单履约约定\n\n## 创建与交接\n\n订单中心负责结算，仓库完成整单交接后更新发货状态。\n");
await loadSpec("orders", "dbml", "orders.dbml", "交易与仓配数据模型", "Table sales.orders {\n  id varchar [pk]\n  customer_id varchar [not null]\n}\n");
await loadSpec("inventory", "markdown", "inventory.md", "库存预留与释放");
await loadSpec("dispatch", "markdown", "dispatch.md", "仓配交接手册");
for (const [service, title] of [
  ["orders", "订单履约 API"],
  ["inventory", "可售库存 API"],
]) {
  const file = service + ".yaml";
  const spec = await loadSpec(service, "openapi", file, title);
  // Only expose the bundled synthetic contract. A later user edit stays private.
  if (spec.content !== (await readFile(new URL(file, import.meta.url), "utf8"))) continue;
  const path = "services/" + spec.serviceId + "/openapi";
  const provider = await api(path);
  const envId = spec.serviceId + "-sandbox";
  let environment = provider.environments.find((row) => row.id === envId);
  const pendingUrl = "/demo-fulfillment/pending-mock";
  const variables = [
    { key: "orderId", value: "ORD-1042", enabled: true, sensitive: false },
    { key: "sku", value: "PACK-18", enabled: true, sensitive: false },
  ];
  if (!environment && !provider.settings.mockEnabled) {
    environment = await api(path + "/environments", "POST", {
      id: envId,
      slug: "sandbox",
      name: "履约沙箱",
      baseUrl: pendingUrl,
      requestMode: "browser",
      variables,
    });
  }
  if (environment?.baseUrl === pendingUrl) {
    const mock = await api(path + "/mock", "POST");
    environment = await api(path + "/environments/" + envId, "PUT", {
      slug: "sandbox",
      name: "履约沙箱",
      baseUrl: origin + "/api/specx/mock/openapi/" + mock.token,
      requestMode: "browser",
      variables,
    });
  }
  const mockPrefix = origin + "/api/specx/mock/openapi/";
  if (!environment?.baseUrl.startsWith(mockPrefix) || !/^m_[a-f0-9]{64}$/.test(environment.baseUrl.slice(mockPrefix.length))) continue;
  if (!provider.settings.defaultEnvironmentId) {
    const { defaultServerUrl, schemaDisplay, showOperationId } = provider.settings;
    await api(path + "/settings", "PUT", { defaultEnvironmentId: envId, defaultServerUrl, schemaDisplay, showOperationId });
  }
  const publications = "specifications/" + spec.id + "/publications";
  let publication = (await api(publications)).items.find((row) => row.title === title && row.version === spec.version);
  if (!publication) {
    const { digest } = await api("specifications/" + spec.id + "/publication-preview/" + spec.version);
    publication = await api(publications, "POST", { version: spec.version, title, description: "全渠道履约演示契约", digest, allowTryIt: true, showDownload: true, environments: [{ name: "履约沙箱", baseUrl: environment.baseUrl, variables: [] }] });
  }
  console.log(title + " · " + origin + "/docs/openapi/" + publication.id);
}

const refName = process.env.SPECX_DEMO_GIT_BRANCH;
if (refName) {
  const serviceId = root + "-dispatch";
  const id = serviceId + "-carrier-events";
  if (!catalog.specifications.some((spec) => spec.id === id)) {
    await api("services/" + serviceId + "/repository", "POST", { repositoryUrl: "https://github.com/souloss/specx" }, { "idempotency-key": serviceId + "-repository" });
    await ensure("specifications", { id, serviceId, kind: "markdown", title: "承运商回执契约", content: "", source: { path: "examples/fulfillment/carrier-events.md", refKind: "branch", refName } });
  }
}
