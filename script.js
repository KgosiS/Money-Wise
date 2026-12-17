import { calculatePositionRisk, formatSastTimestamp, southAfricaDate } from "./analysis.mjs";
import {
  readCookiePreferences,
  writeCookiePreferences,
} from "./cookie-preferences.mjs";

const API = "/api";
const DEFAULT_SETTINGS = {
  balanceZar: 450,
  riskPercent: 0.5,
  usdZar: 18,
  minimumUnits: 1000,
  unitStep: 1000,
  spreadPips: 1.5,
  commissionPerStandardLotZar: 0,
  maxDailyLossPercent: 1,
  maxTradesPerDay: 2,
  manualNewsNote: "",
};
const pageTitles = {
  dashboard: "Overview",
  analysis: "Daily analysis",
  chart: "Price chart",
  calculator: "Risk calculator",
  journal: "Trade journal",
  history: "Report history",
  settings: "Settings",
  billing: "Subscription",
  admin: "Administration",
};
const state = {
  user: null,
  settings: { ...DEFAULT_SETTINGS },
  market: null,
  analysis: null,
  reports: [],
  recommendations: null,
  trades: [],
  news: [],
  timeframe: "M15",
  loading: false,
  streamConnected: false,
  selectedPlanKey: null,
  checkoutCustomerReady: false,
  checkoutCustomerId: null,
  checkoutCustomerUsername: null,
};
let toastTimer;
let marketRefreshPromise;
let marketSocket;
let streamReconnectTimer;
let streamGeneration = 0;
let streamAttempts = 0;
let quoteRenderTimer;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const money = new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR", minimumFractionDigits: 2 });
const priceFormat = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 5, maximumFractionDigits: 5 });
const wholeNumber = new Intl.NumberFormat("en-ZA", { maximumFractionDigits: 0 });
const PAYMENT_STATUS_POLL_INTERVAL_MS = 3000;
const PAYMENT_STATUS_POLL_TIMEOUT_MS = 90_000;

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    throw new Error("The private API is not available. Deploy the Cloudflare Worker and D1 database using the README setup steps.");
  }
  const result = await response.json();
  if (!response.ok) {
    const failure = new Error(result.error ?? `Request failed (${response.status}).`);
    failure.status = response.status;
    throw failure;
  }
  return result;
}

function showAuth(message = "") {
  stopMarketStream();
  state.user = null;
  $("#activation-screen").classList.add("hidden");
  $("#public-site").classList.add("hidden");
  $("#application").classList.add("hidden");
  $("#auth-screen").classList.remove("hidden");
  if (message) showAuthMessage(message);
  api("/auth/setup-status").then(({ setupAvailable }) => {
    $("#login-form").classList.toggle("hidden", setupAvailable);
    $("#initial-admin-form").classList.toggle("hidden", !setupAvailable);
    $("#auth-footnote").textContent = setupAvailable
      ? "This one-time setup creates only the operator account. Customers register from the public pricing page."
      : "Customers sign in with their unique username. Email is an unverified billing contact; forgotten passwords require operator assistance.";
  }).catch((cause) => showAuthMessage(cause.message));
}

function showLanding() {
  stopMarketStream();
  state.user = null;
  $("#application").classList.add("hidden");
  $("#auth-screen").classList.add("hidden");
  $("#activation-screen").classList.add("hidden");
  $("#public-site").classList.remove("hidden");
  loadPublicDetails();
}

function showAuthMessage(message, kind = "error") {
  const target = $("#auth-message");
  target.textContent = message;
  target.className = `notice ${kind === "success" ? "notice-info" : "notice-warning"}`;
}

function showApplication(user) {
  state.user = user;
  $("#account-name").textContent = user.username;
  const emailNotice = $("#email-verification-notice");
  emailNotice.classList.toggle("hidden", user.role !== "customer" || user.emailVerified);
  $$(".admin-only").forEach((item) => item.classList.toggle("hidden", user.role !== "admin"));
  $("#public-site").classList.add("hidden");
  $("#auth-screen").classList.add("hidden");
  $("#activation-screen").classList.add("hidden");
  $("#application").classList.remove("hidden");
  const restricted = user.role !== "admin" && !user.entitled;
  $("#application").classList.toggle("application--restricted", restricted);
  $("#mobile-bottom-navigation").classList.toggle("hidden", restricted);
  $$(".nav-link[data-page]").forEach((item) => {
    item.classList.toggle("hidden", restricted && item.dataset.page !== "billing");
  });
  navigate(restricted ? "billing" : location.hash.slice(1) || "dashboard", { historyMode: "replace" });
  if (restricted) {
    stopMarketStream();
    return;
  }
  refreshAll();
  startMarketStream();
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 4200);
}

function openCookiePreferences() {
  $("#cookie-banner").classList.remove("hidden");
  $("#cookie-preference-details").classList.remove("hidden");
  $("#cookie-manage-button").classList.add("hidden");
  $("#cookie-manage-button").setAttribute("aria-expanded", "true");
  $("#cookie-save-button").classList.remove("hidden");
  $("#cookie-save-button").focus();
}

function saveCookiePreferences(choice) {
  try {
    writeCookiePreferences(localStorage, choice);
  } catch {
    showToast("Your preference applies for this visit only because browser storage is unavailable.");
  }
  $("#cookie-banner").classList.add("hidden");
}

function initializeCookiePreferences() {
  $("#cookie-manage-button").addEventListener("click", openCookiePreferences);
  $("#cookie-preferences-button").addEventListener("click", openCookiePreferences);
  $("#cookie-preferences-app-button").addEventListener("click", openCookiePreferences);
  $("#cookie-accept-button").addEventListener("click", () => saveCookiePreferences("all"));
  $("#cookie-reject-button").addEventListener("click", () => saveCookiePreferences("necessary"));
  $("#cookie-save-button").addEventListener("click", () => saveCookiePreferences("necessary"));

  let saved;
  try {
    saved = readCookiePreferences(localStorage);
  } catch {
    showToast("Cookie preferences could not be loaded. Necessary sign-in cookies still work.");
  }
  if (saved) return;

  $("#cookie-banner").classList.remove("hidden");
}

function formatPrice(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? priceFormat.format(Number(value)) : "—";
}

function formatZar(value) {
  return Number.isFinite(Number(value)) ? money.format(Number(value)) : "—";
}

function formatSast(value, options = {}) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-ZA", {
    timeZone: "Africa/Johannesburg",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    ...options,
  }).format(date);
}

function todayLabel() {
  return new Intl.DateTimeFormat("en-ZA", {
    timeZone: "Africa/Johannesburg",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());
}

function setText(selector, value) {
  const element = $(selector);
  if (element) element.textContent = value;
}

function displaySession() {
  const now = new Date();
  const partsFor = (zone) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    return {
      weekday: parts.find((part) => part.type === "weekday")?.value,
      hour: Number(parts.find((part) => part.type === "hour")?.value),
    };
  };
  const london = partsFor("Europe/London");
  const newYork = partsFor("America/New_York");
  const closed = !forexSessionOpen(now);
  let session = "Quiet / off-session";
  if (london.hour >= 8 && london.hour < 17 && newYork.hour >= 8 && newYork.hour < 17) session = "London + New York";
  else if (london.hour >= 8 && london.hour < 17) session = "London session";
  else if (newYork.hour >= 8 && newYork.hour < 17) session = "New York session";
  else if (london.hour >= 0 && london.hour < 8) session = "Asia / early Europe";
  const sessionLabel = closed ? "Weekend close" : session;
  $("#market-session").textContent = sessionLabel;
  $(".market-pill").setAttribute("aria-label", `Market session: ${sessionLabel}`);
  $("#session-name").textContent = closed ? "Weekend close" : session;
  $("#market-dot").classList.toggle("open", !closed);
  $("#sast-clock").textContent = `SAST ${new Intl.DateTimeFormat("en-ZA", {
    timeZone: "Africa/Johannesburg",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now)}`;
}

function forexSessionOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const weekday = parts.find((part) => part.type === "weekday")?.value;
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  return weekday !== "Sat" && !(weekday === "Sun" && hour < 17) && !(weekday === "Fri" && hour >= 17);
}

function syncNavigationAccessibility() {
  const sidebar = $("#sidebar");
  const isMobile = window.matchMedia("(max-width: 760px)").matches;
  const sidebarBrand = $("#sidebar .brand");
  if (!isMobile) sidebar.classList.remove("open");
  if (isMobile) {
    sidebarBrand.tabIndex = -1;
    sidebarBrand.setAttribute("aria-hidden", "true");
  } else {
    sidebarBrand.removeAttribute("tabindex");
    sidebarBrand.removeAttribute("aria-hidden");
  }
  const isOpen = isMobile && sidebar.classList.contains("open");
  sidebar.inert = isMobile && !isOpen;
  $("#main-content").inert = isOpen;
  $("#mobile-bottom-navigation").inert = isOpen;
  if (isMobile) sidebar.setAttribute("aria-hidden", String(!isOpen));
  else sidebar.removeAttribute("aria-hidden");
  $("#sidebar-backdrop").classList.toggle("hidden", !isOpen);
  $("#menu-button").setAttribute("aria-expanded", String(isOpen));
  $("#menu-button").setAttribute("aria-label", isOpen ? "Close navigation" : "Open navigation");
  $("#mobile-nav-more").setAttribute("aria-expanded", String(isOpen));
  $("#mobile-nav-more").setAttribute("aria-label", isOpen ? "Close navigation" : "More navigation");
}

function closeMobileNavigation(restoreFocus = false) {
  $("#sidebar").classList.remove("open");
  syncNavigationAccessibility();
  if (restoreFocus) {
    const control = window.matchMedia("(max-width: 760px)").matches &&
      !$("#mobile-bottom-navigation").classList.contains("hidden")
      ? $("#mobile-nav-more")
      : $("#menu-button");
    control.focus();
  }
}

function toggleMobileNavigation() {
  $("#sidebar").classList.toggle("open");
  syncNavigationAccessibility();
  if ($("#sidebar").classList.contains("open")) {
    $("#sidebar .mobile-secondary-route:not(.hidden)")?.focus();
  }
}

function syncMobileNavigation(page) {
  const nav = $("#mobile-bottom-navigation");
  const more = $("#mobile-nav-more");
  const direct = $(`#mobile-bottom-navigation [data-page="${page}"]`);
  const selected = direct?.getClientRects().length ? direct : more;
  const moreLabels = {
    history: "History",
    billing: "Billing",
    settings: "Settings",
    admin: "Admin",
    journal: "Journal",
  };
  more.querySelector(".mobile-nav-label").textContent = selected === more
    ? moreLabels[page] ?? "More"
    : "More";
  $$(".mobile-nav-link").forEach((button) => {
    const active = button === selected;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });

  const indicator = $("#mobile-nav-indicator");
  const navRect = nav.getBoundingClientRect();
  if (!selected || navRect.width === 0) return;
  const itemRect = selected.getBoundingClientRect();
  const offset = itemRect.left - navRect.left + itemRect.width / 2 - indicator.offsetWidth / 2;
  nav.style.setProperty("--mobile-nav-indicator-x", `${offset}px`);
}

function navigate(page, { historyMode = "push" } = {}) {
  if (!pageTitles[page]) page = "dashboard";
  if (page === "admin" && state.user?.role !== "admin") page = "dashboard";
  if (state.user?.role !== "admin" && !state.user?.entitled) page = "billing";
  const pageWasActive = $(`#page-${page}`).classList.contains("active");
  $$(".page").forEach((section) => section.classList.toggle("active", section.id === `page-${page}`));
  $$(".nav-link[data-page]").forEach((button) => button.classList.toggle("active", button.dataset.page === page));
  syncMobileNavigation(page);
  $("#page-title").textContent = pageTitles[page];
  closeMobileNavigation();
  const routeHash = `#${page}`;
  if (location.hash !== routeHash) {
    if (historyMode === "push") history.pushState({ page }, "", routeHash);
    else if (historyMode === "replace") history.replaceState({ page }, "", routeHash);
  }
  if (pageWasActive) return;
  const heading = $(`#page-${page} h1`);
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  if (page === "chart") requestAnimationFrame(drawCharts);
  if (page === "admin") loadAdminData();
  if (page === "billing") loadBillingData();
}

function calculateForSettings(stopPips, quoteSpreadPips = null) {
  return calculatePositionRisk({
    balanceZar: Number(state.settings.balanceZar),
    riskPercent: Number(state.settings.riskPercent),
    stopPips,
    spreadPips: Number.isFinite(quoteSpreadPips) ? quoteSpreadPips : Number(state.settings.spreadPips),
    commissionPerStandardLotZar: Number(state.settings.commissionPerStandardLotZar),
    usdZar: Number(state.settings.usdZar),
    minimumUnits: Number(state.settings.minimumUnits),
    unitStep: Number(state.settings.unitStep),
  });
}

function validateMarketPayload(payload) {
  if (!payload || payload.symbol !== "GBP/USD" || !payload.candles || !payload.analysis) {
    throw new Error("The market response did not contain the expected GBP/USD data.");
  }
  for (const timeframe of ["M15", "H1", "H4", "D1"]) {
    if (!Array.isArray(payload.candles[timeframe])) throw new Error(`Missing ${timeframe} candles.`);
    payload.candles[timeframe] = payload.candles[timeframe].filter((candle) =>
      candle && typeof candle === "object" &&
      Number.isFinite(candle.timestamp) &&
      [candle.open, candle.high, candle.low, candle.close].every((value) => Number.isFinite(Number(value))) &&
      Number(candle.low) > 0 &&
      Number(candle.high) >= Math.max(Number(candle.open), Number(candle.close), Number(candle.low)) &&
      Number(candle.low) <= Math.min(Number(candle.open), Number(candle.close), Number(candle.high))
    );
    if (payload.forming?.[timeframe]) {
      const candle = payload.forming[timeframe];
      if (!Number.isFinite(candle.timestamp) ||
          ![candle.open, candle.high, candle.low, candle.close].every((value) => Number.isFinite(Number(value))) ||
          Number(candle.low) <= 0 ||
          Number(candle.high) < Math.max(Number(candle.open), Number(candle.close), Number(candle.low)) ||
          Number(candle.low) > Math.min(Number(candle.open), Number(candle.close), Number(candle.high))) {
        payload.forming[timeframe] = null;
      }
    }
  }
  return payload;
}

function currentAnalysis(market) {
  const base = structuredClone(market.analysis);
  const now = Date.now();
  base.opportunities?.forEach((opportunity) => {
    if (opportunity.expiresAt && Date.parse(opportunity.expiresAt) <= now) {
      opportunity.status = "EXPIRED";
      opportunity.rankScore = 0;
      if (!opportunity.reasons?.some((reason) => /expired at 22:00 SAST/i.test(reason))) {
        opportunity.reasons = [...(opportunity.reasons ?? []), "Setup expired at 22:00 SAST."];
      }
    }
  });
  const activeOpportunity = base.opportunities?.find((opportunity) => opportunity.status === "ACTIVE");
  base.recommendation = activeOpportunity?.direction ?? "NO TRADE";
  if (market.freshness === "CLOSED" || !forexSessionOpen()) {
    base.recommendation = "NO TRADE";
    base.stale = true;
    base.reasons = ["The GBP/USD market is closed. The displayed price is the provider's last indicative quote; no trade is available."];
    base.opportunities?.forEach((opportunity) => {
      if (opportunity.status === "ACTIVE") opportunity.status = "PENDING";
    });
    return base;
  }
  if (market.freshness !== "LIVE" || market.cacheStale || !market.quote?.quoteTimestamp) {
    base.recommendation = "NO TRADE";
    base.stale = true;
    base.reasons = ["The live quote or latest complete candle is stale, or its provider timestamp is unavailable."];
    base.opportunities?.forEach((opportunity) => {
      if (opportunity.status === "ACTIVE") opportunity.status = "PENDING";
    });
    return base;
  }
  if (!activeOpportunity || !["BUY", "SELL"].includes(base.recommendation)) return base;
  const entry = base.entryZone ? (base.entryZone.low + base.entryZone.high) / 2 : null;
  const stopPips = Number.isFinite(entry) && Number.isFinite(base.stopLoss)
    ? Math.abs(entry - base.stopLoss) / 0.0001
    : null;
  if (!Number.isFinite(stopPips) || stopPips <= 0) {
    base.recommendation = "NO TRADE";
    base.reasons = ["The proposed stop distance is unavailable; no position size was calculated."];
    return base;
  }
  const spreadPips = Number.isFinite(market.quote?.spread)
    ? Number(market.quote.spread) / 0.0001
    : Number(state.settings.spreadPips);
  const sizing = calculateForSettings(stopPips, spreadPips);
  base.risk = { ...sizing, stopPips, spreadPips };
  if (sizing.positionTooLarge) {
    base.recommendation = "NO TRADE";
    activeOpportunity.status = "BLOCKED_BY_RISK";
    activeOpportunity.technicalStatus = "VALID";
    activeOpportunity.risk = sizing;
    activeOpportunity.risk.status = "UNSUITABLE CAPITAL";
    base.reasons = [
      "NO TRADE — POSITION SIZE TOO LARGE.",
      `At ${state.settings.riskPercent}% risk, the budget is ${formatZar(sizing.riskBudgetZar)}. The broker minimum of ${wholeNumber.format(sizing.minimumUnits)} units exceeds that budget after estimated costs.`,
    ];
    base.entryZone = null;
    base.stopLoss = null;
    base.takeProfit = null;
    base.riskReward = null;
    return base;
  }
  base.risk.units = sizing.units;
  base.risk.estimatedRiskZar = sizing.estimatedRiskZar;
  activeOpportunity.risk = base.risk;
  return base;
}

async function refreshMarketData({ saveReport = true } = {}) {
  if (!state.user) return;
  if (marketRefreshPromise) return marketRefreshPromise;
  marketRefreshPromise = (async () => {
    try {
      const payload = validateMarketPayload(await api("/market"));
      state.market = payload;
      state.analysis = currentAnalysis(payload);
      renderMarket();
      if (saveReport && payload.freshness === "LIVE" && !payload.cacheStale) await saveDailyReport();
    } catch (cause) {
      state.market = null;
      state.analysis = null;
      if (cause.status === 401) showAuth("Your session has expired. Please sign in again.");
      else renderUnavailable(cause.message);
    }
  })();
  try {
    await marketRefreshPromise;
  } finally {
    marketRefreshPromise = null;
  }
}

async function refreshAll({ includeMarket = true } = {}) {
  if (!state.user || state.loading) return;
  state.loading = true;
  $("#refresh-button").disabled = true;
  $("#refresh-button").classList.add("is-loading");
  const requests = [
    api("/settings"),
    api("/reports"),
    api("/trades"),
    api("/news"),
  ];
  if (includeMarket) requests.push(refreshMarketData({ saveReport: false }));
  const results = await Promise.allSettled(requests);
  const [settings, reports, trades, news] = results;
  if (settings.status === "fulfilled") {
    state.settings = { ...DEFAULT_SETTINGS, ...settings.value };
    populateSettings();
  } else if (settings.reason.status === 401) {
    showAuth("Your session has expired. Please sign in again.");
    finishRefresh();
    return;
  }
  if (reports.status === "fulfilled") state.reports = reports.value;
  if (trades.status === "fulfilled") state.trades = trades.value;
  if (news.status === "fulfilled") state.news = news.value;
  try {
    state.recommendations = await api("/recommendations");
  } catch (cause) {
    state.recommendations = null;
    showToast(`Recommendation history could not be loaded: ${cause.message}`);
  }
  renderSettings();
  renderReports();
  renderLatestRecommendation();
  renderRecommendationHistory();
  renderTrades();
  updateNewsViews();
  if (state.analysis) renderAnalysis(state.analysis);
  renderRiskSummary();
  if (includeMarket && state.market?.freshness === "LIVE" && !state.market.cacheStale) await saveDailyReport();
  finishRefresh();
}

function setStreamStatus(text, stateName = "", detail = "") {
  const status = $("#stream-status");
  status.textContent = text;
  status.setAttribute("aria-label", text);
  status.className = `stream-status ${stateName}`.trim();
  status.title = detail;
  setText("#provider-status", state.streamConnected ? "SIGNALR CONNECTED" : "REST AVAILABLE");
}

function stopMarketStream() {
  streamGeneration += 1;
  clearTimeout(streamReconnectTimer);
  streamReconnectTimer = null;
  state.streamConnected = false;
  if (marketSocket) {
    const socket = marketSocket;
    marketSocket = null;
    socket.close();
  }
  setStreamStatus("STREAM OFFLINE", "disconnected");
}

function startMarketStream() {
  if (!state.user) return;
  streamGeneration += 1;
  streamAttempts = 0;
  setStreamStatus("CONNECTING", "");
  connectMarketStream(streamGeneration);
}

function scheduleStreamReconnect(generation, detail = "Market stream interrupted; retrying.") {
  if (!state.user || generation !== streamGeneration) return;
  state.streamConnected = false;
  setStreamStatus("RECONNECTING", "disconnected", detail);
  clearTimeout(streamReconnectTimer);
  const delay = Math.min(30_000, 1000 * (2 ** Math.min(streamAttempts, 5)));
  streamAttempts += 1;
  streamReconnectTimer = setTimeout(() => connectMarketStream(generation), delay);
}

function signalRInvoke(socket, target, args) {
  socket.send(`${JSON.stringify({ type: 1, target, arguments: args })}\u001e`);
}

async function connectMarketStream(generation) {
  if (!state.user || generation !== streamGeneration) return;
  try {
    const response = await fetch("https://biquote.io/hubs/tick/negotiate?negotiateVersion=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!response.ok) throw new Error(`SignalR negotiation failed (${response.status}).`);
    const negotiation = await response.json();
    if (typeof negotiation.connectionToken !== "string" || generation !== streamGeneration) {
      throw new Error("BiQuote did not return a valid stream connection token.");
    }
    const socket = new WebSocket(
      `wss://biquote.io/hubs/tick?id=${encodeURIComponent(negotiation.connectionToken)}`
    );
    marketSocket = socket;
    let handshakeComplete = false;
    socket.addEventListener("open", () => {
      socket.send('{"protocol":"json","version":1}\u001e');
    });
    socket.addEventListener("message", (event) => {
      for (const frame of String(event.data).split("\u001e").filter(Boolean)) {
        let packet;
        try {
          packet = JSON.parse(frame);
        } catch {
          socket.close();
          return;
        }
        if (!handshakeComplete) {
          if (packet.error) {
            socket.close();
            return;
          }
          handshakeComplete = true;
          state.streamConnected = true;
          setStreamStatus("STREAM CONNECTED", "connected");
          setTimeout(() => {
            if (marketSocket === socket && state.streamConnected) streamAttempts = 0;
          }, 30_000);
          signalRInvoke(socket, "Subscribe", [["GBPUSD"]]);
          for (const interval of ["15m", "1h", "4h", "1d"]) {
            signalRInvoke(socket, "SubscribeCandles", [["GBPUSD"], interval]);
          }
          refreshMarketData();
          continue;
        }
        if (packet.type === 1 && Array.isArray(packet.arguments)) {
          if (packet.target === "ReceiveTick") updateMarketTick(packet.arguments[0]);
          if (packet.target === "ReceiveCandle") refreshMarketData();
        } else if (packet.type === 7) {
          socket.close();
          return;
        }
      }
    });
    socket.addEventListener("close", (event) => {
      if (marketSocket === socket) marketSocket = null;
      scheduleStreamReconnect(generation, event.reason || `Stream closed (${event.code}); retrying.`);
    });
    socket.addEventListener("error", () => socket.close());
  } catch (cause) {
    scheduleStreamReconnect(generation, cause.message || "SignalR negotiation failed; retrying.");
  }
}

function updateMarketTick(tick) {
  if (!state.user || !state.market || String(tick?.symbol ?? "").toUpperCase() !== "GBPUSD") return;
  if (!forexSessionOpen()) return;
  const timestamp = Date.parse(tick.timestamp);
  const now = Date.now();
  const bid = Number(tick.bid);
  const ask = Number(tick.ask);
  const mid = Number(tick.mid);
  const price = Number.isFinite(mid) && mid > 0 ? mid :
    Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid ? (bid + ask) / 2 : NaN;
  if (!Number.isFinite(timestamp) || timestamp > now + 10_000 || now - timestamp > 5 * 60_000 || !Number.isFinite(price)) return;
  const oldTimestamp = Date.parse(state.market.quoteTimestamp ?? "");
  if (Number.isFinite(oldTimestamp) && timestamp < oldTimestamp - 1000) return;
  state.market.quote = {
    ...state.market.quote,
    bid: Number.isFinite(bid) && bid > 0 ? bid : null,
    ask: Number.isFinite(ask) && ask > 0 ? ask : null,
    price,
    spread: Number.isFinite(bid) && Number.isFinite(ask) && ask >= bid
      ? ask - bid
      : Number.isFinite(Number(tick.spread)) && Number(tick.spread) >= 0 ? Number(tick.spread) : null,
    quoteTimestamp: timestamp,
    marketState: "open",
    stale: false,
    quoteAgeSeconds: Math.max(0, Math.floor((now - timestamp) / 1000)),
    source: tick.source ?? state.market.quote.source,
  };
  state.market.quoteTimestamp = new Date(timestamp).toISOString();
  state.market.fetchedAt = new Date(now).toISOString();
  state.market.freshness = "LIVE";
  for (const [timeframe, duration] of Object.entries({
    M15: 15 * 60_000,
    H1: 60 * 60_000,
    H4: 4 * 60 * 60_000,
    D1: 24 * 60 * 60_000,
  })) {
    const forming = state.market.forming?.[timeframe];
    if (!forming) continue;
    const openTime = Math.floor(timestamp / duration) * duration;
    if (forming.timestamp === openTime) {
      forming.high = Math.max(forming.high, price);
      forming.low = Math.min(forming.low, price);
      forming.close = price;
    } else if (forming.timestamp < openTime) {
      state.market.forming[timeframe] = null;
    }
  }
  state.analysis = currentAnalysis(state.market);
  if (!quoteRenderTimer) {
    quoteRenderTimer = setTimeout(() => {
      quoteRenderTimer = null;
      if (state.user && state.market) renderMarket();
    }, 250);
  }
}

function finishRefresh() {
  state.loading = false;
  $("#refresh-button").disabled = false;
  $("#refresh-button").classList.remove("is-loading");
}

async function saveDailyReport() {
  const day = southAfricaDate();
  const report = {
    ...state.analysis,
    quote: state.market.quote,
    source: state.market.source,
    fetchedAt: state.market.fetchedAt,
    providerFreshness: state.market.freshness,
    manualNews: state.news,
    manualNewsNote: state.settings.manualNewsNote,
    riskSettings: {
      balanceZar: Number(state.settings.balanceZar),
      riskPercent: Number(state.settings.riskPercent),
      maxDailyLossPercent: Number(state.settings.maxDailyLossPercent),
      maxTradesPerDay: Number(state.settings.maxTradesPerDay),
    },
  };
  try {
    await api("/reports", { method: "POST", body: JSON.stringify({ day, report }) });
    const existing = state.reports.findIndex((item) => item.day === day);
    const saved = { day, report, updatedAt: new Date().toISOString() };
    if (existing === -1) state.reports.unshift(saved);
    else state.reports[existing] = saved;
  } catch (cause) {
    showToast(`Analysis is available but the daily report was not saved: ${cause.message}`);
  }
}

function renderUnavailable(message) {
  $("#market-alert").classList.remove("hidden");
  $("#market-alert").innerHTML = "";
  const strong = document.createElement("strong");
  strong.textContent = "Market data unavailable. ";
  $("#market-alert").append(strong, document.createTextNode(message));
  $("#feed-badge").textContent = "NO FEED";
  $("#feed-badge").className = "live-badge none";
  setText("#current-price", "—");
  setText("#quote-mode", "Not connected");
  setText("#quote-time", "Awaiting market data");
  setText("#bid-price", "—");
  setText("#ask-price", "—");
  setText("#spread-value", "—");
  setText("#day-high", "—");
  setText("#day-low", "—");
  setText("#previous-day-high", "—");
  setText("#previous-day-low", "—");
  setText("#source-name", "BiQuote unavailable");
  setText("#history-readiness", message);
  setText("#session-name", "Unavailable");
  setText("#recommendation-badge", "NO TRADE");
  $("#recommendation-badge").className = "recommendation-badge neutral";
  setText("#market-direction", "Direction unavailable");
  setText("#daily-bias", "Unavailable");
  setText("#signal-explanation", "No current recommendation. Wait for complete, fresh market data.");
  setText("#chart-update", "No data");
  setText("#chart-source-label", "No source connected");
  setText("#chart-last-update", "No data");
  setText("#analysis-recommendation", "NO TRADE");
  $("#analysis-recommendation").className = "recommendation-badge neutral";
  setText("#analysis-direction", "Unavailable");
  setText("#analysis-bias", "Unavailable");
  setText("#analysis-bias-explanation", "Directional bias is unavailable until validated timeframe evidence is available.");
  setText("#analysis-timestamp", "No current feed");
  setText("#timeframe-agreement", "Unavailable");
  setText("#analysis-data-quality", "Unavailable");
  setText("#analysis-updated-sast", "Unavailable");
  setText("#entry-zone", "—");
  setText("#setup-stop", "—");
  setText("#setup-target", "—");
  setText("#setup-rr", "—");
  setText("#report-support", "—");
  setText("#report-resistance", "—");
  setText("#report-major-support", "—");
  setText("#report-major-resistance", "—");
  setText("#report-demand-zones", "—");
  setText("#report-supply-zones", "—");
  setText("#report-high", "—");
  setText("#report-low", "—");
  setText("#report-adr", "—");
  setText("#report-today-range", "—");
  setText("#structure-d1", "—");
  setText("#structure-h4", "—");
  $("#analysis-reasons").replaceChildren();
  const reason = document.createElement("li");
  reason.textContent = message;
  $("#analysis-reasons").append(reason);
  $("#indicator-rows").innerHTML = '<tr><td colspan="8" class="empty-cell">No completed candle data to analyse.</td></tr>';
  renderOpportunityCards([], "#dashboard-opportunities");
  renderOpportunityCards([], "#analysis-opportunities");
  renderSessionAnalysis([]);
  renderLevels([], []);
  drawCharts();
  updateNewsViews();
}

function renderMarket() {
  const market = state.market;
  const analysis = state.analysis;
  const live = market.freshness === "LIVE" && !market.cacheStale;
  const closed = market.freshness === "CLOSED";
  $("#market-alert").classList.toggle("hidden", live);
  if (!live) {
    $("#market-alert").textContent = closed
      ? "The GBP/USD market is closed. Showing the last indicative price; setups are not actionable."
      : market.providerNote
        ? `Market data is stale or delayed. Ranked ideas remain non-actionable. Provider: ${market.providerNote}`
        : "Market data is stale or delayed. Ranked ideas remain non-actionable.";
  }
  $("#feed-badge").textContent = closed ? "MARKET CLOSED" : live ? "FRESH · INDICATIVE" : "STALE / DELAYED";
  $("#feed-badge").className = `live-badge ${live ? "" : "stale"}`;
  setText("#current-price", formatPrice(market.quote?.price));
  setText("#quote-mode", live ? "Recent provider quote; indicative" : "Not current; no signal");
  setText("#quote-time", market.quoteTimestamp ? `Updated ${formatSast(market.quoteTimestamp)}` : "Provider timestamp unavailable");
  setText("#bid-price", formatPrice(market.quote?.bid));
  setText("#ask-price", formatPrice(market.quote?.ask));
  setText("#spread-value", Number.isFinite(market.quote?.spread)
    ? `${(market.quote.spread / 0.0001).toFixed(1)} pips`
    : "Unavailable");
  setText("#day-high", formatPrice(analysis.levels.todayHigh));
  setText("#day-low", formatPrice(analysis.levels.todayLow));
  setText("#previous-day-high", formatPrice(analysis.levels.previousDayHigh));
  setText("#previous-day-low", formatPrice(analysis.levels.previousDayLow));
  setText("#source-name", market.quote.source ? `${market.source} · ${market.quote.source}` : market.source);
  setText("#chart-update", market.fetchedAt ? `Received ${formatSast(market.fetchedAt)}` : "No data");
  setText("#chart-source-label", `${market.source} · ${market.freshness.toLowerCase()} · indicative`);
  setText("#chart-last-update", market.fetchedAt ? `Received ${formatSast(market.fetchedAt)}` : "No data");
  const counts = market.history?.counts ?? {};
  const required = market.history?.required ?? {};
  const short = ["M15", "H1", "H4", "D1"].filter((timeframe) =>
    Number(counts[timeframe] ?? 0) < Number(required[timeframe] ?? 0)
  );
  const hasCandleGaps = analysis.reasons?.some((reason) => /missing-candle gaps/i.test(reason));
  setText("#history-readiness", short.length
    ? `Partial briefing; some indicators are unavailable. ${short.map((timeframe) =>
      `${timeframe} ${counts[timeframe] ?? 0}/${required[timeframe] ?? "?"}`).join(" · ")}. Available history is still analysed.`
    : hasCandleGaps
      ? "Candle gaps were detected; available validated bars remain in the analysis with reduced confidence."
      : "All timeframe history minimums are met; signal rules still require fresh, aligned conditions.");
  setText("#analysis-reliability", analysis.dataReliability?.status ?? "Unavailable");
  updateRecommendation(analysis);
  renderAnalysis(analysis);
  renderOpportunityCards(analysis.opportunities ?? [], "#dashboard-opportunities");
  renderOpportunityCards(analysis.opportunities ?? [], "#analysis-opportunities");
  renderSessionAnalysis(analysis.sessions ?? []);
  renderLevels(analysis.levels.resistances ?? analysis.levels.resistance ?? [], analysis.levels.supports ?? analysis.levels.support ?? []);
  renderIndicators(analysis.indicators);
  renderLatestRecommendation();
  drawCharts();
}

function renderLatestRecommendation() {
  const record = state.recommendations?.latest;
  const empty = $("#recommendation-empty");
  const content = $("#recommendation-content");
  const direction = $("#recommendation-direction");
  const status = $("#recommendation-status");
  if (!record) {
    empty.classList.remove("hidden");
    content.classList.add("hidden");
    empty.textContent = state.recommendations
      ? "No safe trade idea right now."
      : "Recommendation history is temporarily unavailable. No idea is being assumed.";
    $(".latest-recommendation").removeAttribute("data-direction");
    return;
  }

  empty.classList.add("hidden");
  content.classList.remove("hidden");
  $(".latest-recommendation").dataset.direction = record.direction;
  direction.textContent = `${record.direction} GBP/USD`;
  const statusLabels = {
    ACTIVE: "Ready · conditions confirmed",
    PENDING: "Waiting for the right entry",
    INVALIDATED: "This idea is no longer valid",
    EXPIRED: "This idea has expired",
    BLOCKED_BY_RISK: "Blocked by your risk limits",
  };
  const statusActions = {
    ACTIVE: "Entry conditions are confirmed. If you choose to act, check your broker's latest price and costs first. No order has been placed.",
    PENDING: "Wait for the right entry confirmation. Do not enter early. No order has been placed.",
    INVALIDATED: "Do not enter this idea; its conditions failed. No trade has been placed.",
    EXPIRED: "Do not enter this idea; its validity period has ended. No trade has been placed.",
    BLOCKED_BY_RISK: "Do not enter this setup. It does not fit your current account risk limits.",
  };
  const statusClass = String(record.status ?? "").toLowerCase();
  status.textContent = statusLabels[record.status] ?? "Status unavailable";
  status.className = `recommendation-status ${statusClass}`;
  setText("#recommendation-sentence", record.direction === "BUY"
    ? "A possible opportunity if GBP/USD moves higher and your entry conditions are met."
    : "A possible opportunity if GBP/USD moves lower and your entry conditions are met.");
  setText("#recommendation-action", statusActions[record.status] ??
    "Check the full analysis before making any decision. No trade has been placed.");
  const currentSafety = $("#recommendation-current-safety");
  if (["INVALIDATED", "EXPIRED", "BLOCKED_BY_RISK"].includes(record.status)) {
    currentSafety.textContent = record.status === "BLOCKED_BY_RISK"
      ? "No safe trade idea right now — this suggestion does not fit your risk limits."
      : `No safe trade idea right now — the latest suggestion ${record.status === "EXPIRED" ? "has expired" : "is no longer valid"}.`;
    currentSafety.classList.remove("hidden");
  } else {
    currentSafety.textContent = "";
    currentSafety.classList.add("hidden");
  }
  setText("#recommendation-created-at", formatSastTimestamp(record.createdAt));
  setText("#recommendation-updated-at", formatSastTimestamp(record.updatedAt));
  setText("#recommendation-valid-until", formatSastTimestamp(record.validUntil));
  setText("#recommendation-confidence", record.confidence != null && Number.isFinite(Number(record.confidence))
    ? `${Math.round(Number(record.confidence))}/100`
    : "Unavailable");
  const zone = record.entryZone;
  const entry = zone && Number.isFinite(Number(zone.low)) && Number.isFinite(Number(zone.high))
    ? `${formatPrice(zone.low)} – ${formatPrice(zone.high)}`
    : formatPrice(record.entryPrice);
  setText("#recommendation-entry", entry);
  setText("#recommendation-stop", formatPrice(record.stopLoss));
  setText("#recommendation-tp1", formatPrice(record.takeProfits?.[0]));
  setText("#recommendation-tp2", formatPrice(record.takeProfits?.[1]));
  setText("#recommendation-tp3", formatPrice(record.takeProfits?.[2]));
  setText("#recommendation-rr", record.riskReward != null && Number.isFinite(Number(record.riskReward))
    ? `${Number(record.riskReward).toFixed(2)}:1`
    : "Unavailable");
  setText("#recommendation-price-generated", formatPrice(record.marketPriceAtGeneration));
  setText("#recommendation-price-latest",
    formatPrice(state.market.quote?.price ?? record.latestMarketPrice));

  const snapshot = record.snapshot ?? {};
  const selected = snapshot.selectedOpportunity ?? {};
  const reasons = (selected.reasons ?? []).filter((reason) => typeof reason === "string");
  const directionText = record.direction === "BUY" ? "higher" : "lower";
  setText("#recommendation-why",
    `The latest analysis found market conditions that may support GBP/USD moving ${directionText}.`);
  const trends = snapshot.trends ?? {};
  const alignment = ["D1", "H4", "H1", "M15"]
    .map((timeframe) => `${timeframe} ${trends[timeframe] ?? "unavailable"}`)
    .join(" · ");
  setText("#recommendation-alignment", alignment);
  const confirmation = selected.requiredConfirmation ?? "Not recorded";
  const confirmationFactor = selected.factors?.find((factor) =>
    typeof factor?.label === "string" && /confirmation|breakout|retest|candlestick|sweep/i.test(factor.label)
  )?.label;
  setText("#recommendation-confirmation", confirmationFactor
    ? `${confirmationFactor} ${confirmation}`
    : confirmation);
  setText("#recommendation-invalidation", selected.invalidation ?? "Not recorded");
  const competing = (snapshot.otherCandidates ?? []).find((candidate) =>
    candidate.direction !== record.direction
  );
  setText("#recommendation-ranking", competing
    ? `Ranked above ${competing.direction}: selected confluence score ${selected.score ?? "unavailable"}/100; ${competing.direction} score ${competing.score ?? "unavailable"}/100.`
    : `Selected confluence score: ${selected.score ?? "unavailable"}/100. No competing eligible candidate was recorded.`);

  const alternativeContainer = $("#recommendation-alternative");
  const alternative = state.recommendations?.latestValid;
  if (alternative && alternative.id !== record.id) {
    alternativeContainer.classList.remove("hidden");
    alternativeContainer.textContent =
      `Most recent currently valid alternative: ${alternative.direction} · ${alternative.status === "BLOCKED_BY_RISK" ? "BLOCKED BY RISK" : alternative.status} · Entry ${alternative.entryZone ? `${formatPrice(alternative.entryZone.low)}–${formatPrice(alternative.entryZone.high)}` : formatPrice(alternative.entryPrice)} · generated ${formatSastTimestamp(alternative.createdAt)}.`;
  } else {
    alternativeContainer.classList.add("hidden");
    alternativeContainer.textContent = "";
  }

  const detail = $("#recommendation-full-analysis");
  detail.replaceChildren();
  const reasonsList = document.createElement("ul");
  const analysisReasons = [...(snapshot.analysisReasons ?? []), ...reasons];
  if (analysisReasons.length) {
    for (const reason of analysisReasons) {
      const item = document.createElement("li");
      item.textContent = reason;
      reasonsList.append(item);
    }
  } else {
    const item = document.createElement("li");
    item.textContent = "No detailed reasoning was preserved in the snapshot.";
    reasonsList.append(item);
  }
  const reasoningHeading = document.createElement("h3");
  reasoningHeading.textContent = "Analysis reasoning";
  const factorsHeading = document.createElement("h3");
  factorsHeading.textContent = "Scoring factors";
  const factorsList = document.createElement("ul");
  for (const factor of selected.factors ?? []) {
    const item = document.createElement("li");
    item.textContent = Number.isFinite(Number(factor.points))
      ? `${factor.points > 0 ? "+" : ""}${factor.points} points · ${factor.label}`
      : factor.label ?? "Unspecified factor";
    factorsList.append(item);
  }
  const snapshotHeading = document.createElement("h3");
  snapshotHeading.textContent = "Preserved source and technical snapshot";
  const snapshotText = document.createElement("pre");
  snapshotText.textContent = JSON.stringify(snapshot, null, 2);
  detail.append(reasoningHeading, reasonsList, factorsHeading, factorsList, snapshotHeading, snapshotText);
}

function renderRecommendationHistory() {
  const container = $("#recommendation-history");
  container.replaceChildren();
  const history = state.recommendations?.history ?? [];
  if (!history.length) {
    const empty = document.createElement("p");
    empty.className = "empty-inline";
    empty.textContent = state.recommendations
      ? "No recommendations have been recorded."
      : "Recommendation history is temporarily unavailable.";
    container.append(empty);
    return;
  }
  for (const record of history) {
    const card = document.createElement("article");
    card.className = "recommendation-history-card";
    const generated = document.createElement("div");
    const generatedLabel = document.createElement("span");
    generatedLabel.textContent = "Generated · SAST";
    const generatedValue = document.createElement("strong");
    generatedValue.textContent = formatSastTimestamp(record.createdAt);
    generated.append(generatedLabel, generatedValue);

    const side = document.createElement("div");
    const sideLabel = document.createElement("span");
    sideLabel.textContent = "Direction";
    const sideValue = document.createElement("strong");
    sideValue.textContent = record.direction ?? "Unavailable";
    side.append(sideLabel, sideValue);

    const prices = document.createElement("div");
    const pricesLabel = document.createElement("span");
    pricesLabel.textContent = "Entry · Stop-loss";
    const pricesValue = document.createElement("strong");
    const entryValue = record.entryZone
      ? `${formatPrice(record.entryZone.low)}–${formatPrice(record.entryZone.high)}`
      : formatPrice(record.entryPrice);
    pricesValue.textContent = `${entryValue} · ${formatPrice(record.stopLoss)}`;
    prices.append(pricesLabel, pricesValue);

    const targets = document.createElement("div");
    const targetsLabel = document.createElement("span");
    targetsLabel.textContent = "Take-profit 1 / 2 / 3";
    const targetsValue = document.createElement("strong");
    targetsValue.textContent = (record.takeProfits ?? []).map(formatPrice).join(" / ");
    targets.append(targetsLabel, targetsValue);

    const confidence = document.createElement("div");
    const confidenceLabel = document.createElement("span");
    confidenceLabel.textContent = "Original confidence";
    const confidenceValue = document.createElement("strong");
    confidenceValue.textContent = record.confidence != null && Number.isFinite(Number(record.confidence))
      ? `${Math.round(Number(record.confidence))}/100`
      : "Unavailable";
    confidence.append(confidenceLabel, confidenceValue);

    const finalStatus = document.createElement("div");
    const finalStatusLabel = document.createElement("span");
    finalStatusLabel.textContent = "Final status";
    const finalStatusValue = document.createElement("strong");
    finalStatusValue.className = `setup-status ${String(record.status).toLowerCase()} recommendation-history-status`;
    finalStatusValue.textContent = record.status === "BLOCKED_BY_RISK"
      ? "BLOCKED BY RISK"
      : record.status ?? "Unavailable";
    finalStatus.append(finalStatusLabel, finalStatusValue);

    const outcome = document.createElement("div");
    const outcomeLabel = document.createElement("span");
    outcomeLabel.textContent = "Verifiable outcome";
    const outcomeValue = document.createElement("strong");
    outcomeValue.textContent = record.actualOutcome ?? "Unavailable — no broker execution data";
    outcome.append(outcomeLabel, outcomeValue);
    card.append(generated, side, prices, targets, confidence, finalStatus, outcome);
    container.append(card);
  }
}

function updateRecommendation(analysis) {
  const badge = $("#recommendation-badge");
  const reportBadge = $("#analysis-recommendation");
  const kind = analysis.recommendation === "BUY" ? "buy" : analysis.recommendation === "SELL" ? "sell" : "neutral";
  badge.className = `recommendation-badge ${kind}`;
  reportBadge.className = `recommendation-badge ${kind}`;
  badge.textContent = analysis.recommendation;
  reportBadge.textContent = analysis.recommendation;
  setText("#market-direction", analysis.direction === "bullish" ? "Bullish structure" :
    analysis.direction === "bearish" ? "Bearish structure" : analysis.direction ?? "Unclear");
  setText("#daily-bias", analysis.bias ?? "Neutral");
  setText("#signal-explanation", analysis.reasons?.[0] ?? "No complete setup is present.");
}

function renderAnalysis(analysis) {
  setText("#analysis-direction", analysis.direction ?? "Unclear");
  setText("#analysis-bias", analysis.bias ?? "Unavailable");
  setText("#analysis-bias-explanation", analysis.biasExplanation ?? "Directional bias unavailable.");
  setText("#analysis-timestamp", formatSast(analysis.generatedAt));
  setText("#analysis-updated-sast", formatSast(analysis.generatedAt));
  setText("#timeframe-agreement", analysis.multiTimeframe?.agreement ?? "Unavailable");
  setText("#analysis-data-quality", analysis.dataReliability?.note ?? "Unavailable");
  setText("#analysis-date", todayLabel());
  setText("#valid-day", "Today only");
  setText("#entry-zone", analysis.entryZone
    ? `${formatPrice(analysis.entryZone.low)} - ${formatPrice(analysis.entryZone.high)}`
    : "No setup");
  setText("#setup-stop", formatPrice(analysis.stopLoss));
  setText("#setup-target", formatPrice(analysis.takeProfit));
  setText("#setup-rr", Number.isFinite(analysis.riskReward) ? `1 : ${analysis.riskReward.toFixed(1)}` : "—");
  const expiringOpportunity = (analysis.opportunities ?? [])
    .filter((opportunity) => ["ACTIVE", "PENDING", "BLOCKED_BY_RISK"].includes(opportunity.status) && opportunity.expiresAt)
    .sort((a, b) => (b.rankScore ?? b.score ?? 0) - (a.rankScore ?? a.score ?? 0))[0];
  setText("#setup-expiry", expiringOpportunity ? formatSast(expiringOpportunity.expiresAt) : "No current setup");
  setText("#setup-invalidation", analysis.recommendation === "NO TRADE"
    ? "No active setup. A trend conflict, missing confirmation, stale data or risk-limit breach invalidates a trade."
    : "Invalidate the setup if price closes beyond the stop, trend alignment breaks, a high-impact event is imminent, or today's plan expires.");
  setText("#report-support", formatLevels(analysis.levels.supports ?? analysis.levels.support));
  setText("#report-resistance", formatLevels(analysis.levels.resistances ?? analysis.levels.resistance));
  setText("#report-major-support", formatPrice(analysis.levels.majorSupport));
  setText("#report-major-resistance", formatPrice(analysis.levels.majorResistance));
  setText("#report-demand-zones", formatZones(analysis.zones?.demand));
  setText("#report-supply-zones", formatZones(analysis.zones?.supply));
  setText("#report-high", formatPrice(analysis.levels.previousDayHigh));
  setText("#report-low", formatPrice(analysis.levels.previousDayLow));
  setText("#report-adr", Number.isFinite(analysis.levels.averageDailyRange)
    ? `${(analysis.levels.averageDailyRange / 0.0001).toFixed(1)} pips`
    : "—");
  setText("#report-today-range", `${formatPrice(analysis.levels.todayHigh)} / ${formatPrice(analysis.levels.todayLow)}`);
  setText("#structure-d1", analysis.structure?.D1 ?? "Unavailable");
  setText("#structure-h4", analysis.structure?.H4 ?? "Unavailable");
  setText("#analysis-news-summary", state.settings.manualNewsNote.trim() ||
    "No manual event note entered. Check an authoritative calendar; no free calendar feed is connected.");
  renderNewsList($("#analysis-news-items"), state.news);
  const list = $("#analysis-reasons");
  list.replaceChildren();
  for (const text of analysis.reasons ?? ["No current recommendation."]) {
    const item = document.createElement("li");
    item.textContent = text;
    list.append(item);
  }
  const nextEvent = state.news
    .filter((item) => item.eventAt && Date.parse(item.eventAt) >= Date.now())
    .sort((a, b) => Date.parse(a.eventAt) - Date.parse(b.eventAt))[0];
  setText("#next-market-event", nextEvent
    ? `${nextEvent.currency} · ${nextEvent.title} · ${formatSast(nextEvent.eventAt)} · manual entry`
    : "Unavailable — no upcoming manually entered event.");
}

function renderOpportunityCards(opportunities, selector) {
  const container = $(selector);
  container.replaceChildren();
  if (!opportunities.length) {
    const empty = document.createElement("p");
    empty.className = "empty-inline";
    empty.textContent = "No validated entry candles; prices and levels are unavailable.";
    container.append(empty);
    return;
  }
  const ranked = selector === "#dashboard-opportunities"
    ? ["BUY", "SELL"].map((direction) =>
      opportunities.filter((item) => item.direction === direction)
        .sort((a, b) => (b.rankScore ?? b.score ?? 0) - (a.rankScore ?? a.score ?? 0))[0])
    : [...opportunities].sort((a, b) => (b.rankScore ?? b.score ?? 0) - (a.rankScore ?? a.score ?? 0));
  for (const opportunity of ranked.filter(Boolean)) {
    const card = document.createElement("article");
    card.className = `opportunity-card ${opportunity.direction.toLowerCase()}`;
    const heading = document.createElement("div");
    heading.className = "opportunity-heading";
    const title = document.createElement("strong");
    title.textContent = `${opportunity.direction} · ${opportunity.rankScore ?? opportunity.score ?? 0}/100`;
    const status = document.createElement("span");
    status.className = `setup-status ${String(opportunity.status ?? "INVALIDATED").toLowerCase()}`;
    status.textContent = opportunity.status ?? "UNAVAILABLE";
    heading.append(title, status);
    card.append(heading);
    if (opportunity.status === "BLOCKED_BY_RISK") {
      const technicalState = document.createElement("p");
      technicalState.className = "opportunity-risk";
      technicalState.textContent = "Technical setup is valid; configured capital or daily risk limits prevent execution.";
      card.append(technicalState);
    }
    const details = document.createElement("div");
    details.className = "opportunity-levels";
    const entry = opportunity.entryZone
      ? `${formatPrice(opportunity.entryZone.low)}–${formatPrice(opportunity.entryZone.high)}`
      : "Unavailable";
    const takeProfits = opportunity.takeProfits?.length
      ? opportunity.takeProfits.map((value, index) => `TP${index + 1} ${formatPrice(value)}`).join(" · ")
      : "TPs unavailable";
    details.textContent = `Entry ${entry} · SL ${formatPrice(opportunity.stopLoss)} · ${takeProfits} · R:R ${Number.isFinite(opportunity.riskReward) ? `1:${opportunity.riskReward}` : "—"}`;
    card.append(details);
    const risk = opportunity.risk;
    if (risk) {
      const riskLine = document.createElement("p");
      riskLine.className = "opportunity-risk";
      riskLine.textContent = risk.positionTooLarge
        ? `Not suitable for configured capital: broker minimum exceeds ${formatZar(risk.riskBudgetZar)} risk budget.`
        : `${wholeNumber.format(risk.units)} units · estimated risk ${formatZar(risk.estimatedRiskZar)} · ${risk.status ?? "sized within risk limit"}`;
      card.append(riskLine);
    }
    const reasons = document.createElement("p");
    reasons.className = "opportunity-reasons";
    reasons.textContent = (opportunity.reasons ?? []).slice(0, 3).join(" ");
    card.append(reasons);
    const confirmation = document.createElement("p");
    confirmation.className = "opportunity-confirmation";
    confirmation.textContent = `Confirm: ${opportunity.requiredConfirmation ?? "Unavailable"} Invalidate: ${opportunity.invalidation ?? "Unavailable"} Expires: ${formatSast(opportunity.expiresAt)}.`;
    card.append(confirmation);
    container.append(card);
  }
}

function renderSessionAnalysis(sessions) {
  const container = $("#session-analysis");
  container.replaceChildren();
  if (!sessions.length) {
    const empty = document.createElement("p");
    empty.className = "empty-inline";
    empty.textContent = "No validated candles are available for session analysis.";
    container.append(empty);
    return;
  }
  for (const session of sessions) {
    const card = document.createElement("article");
    card.className = "session-card";
    const title = document.createElement("strong");
    title.textContent = `${session.name} · ${session.status}`;
    const direction = document.createElement("p");
    direction.textContent = `Direction: ${session.direction} · Expected volatility: ${session.expectedVolatility}`;
    const levels = document.createElement("p");
    levels.textContent = `Session high / low: ${formatPrice(session.high)} / ${formatPrice(session.low)}`;
    const breakout = document.createElement("p");
    breakout.textContent = session.potentialBreakout;
    const reversal = document.createElement("p");
    reversal.textContent = session.reversalRisk;
    const validity = document.createElement("p");
    validity.textContent = session.setupValid;
    card.append(title, direction, levels, breakout, reversal, validity);
    container.append(card);
  }
}

function renderLevels(resistances, supports) {
  const drawGroup = (selector, values, label) => {
    const container = $(selector);
    container.replaceChildren();
    if (!Array.isArray(values) || !values.length) {
      const empty = document.createElement("span");
      empty.className = "empty-inline";
      empty.textContent = "No validated levels";
      container.append(empty);
      return;
    }
    values.slice(0, 3).forEach((value, index) => {
      const row = document.createElement("div");
      row.className = "level-line";
      const text = document.createElement("span");
      text.textContent = `${label} ${index + 1}`;
      const price = document.createElement("strong");
      price.textContent = formatPrice(value);
      row.append(text, price);
      container.append(row);
    });
  };
  drawGroup("#resistance-levels", resistances, "R");
  drawGroup("#support-levels", supports, "S");
  setText("#adr-value", state.analysis && Number.isFinite(state.analysis.levels.averageDailyRange)
    ? `${(state.analysis.levels.averageDailyRange / 0.0001).toFixed(1)} pips`
    : "—");
}

function renderIndicators(indicators) {
  const body = $("#indicator-rows");
  body.replaceChildren();
  if (!indicators || !Object.keys(indicators).length) {
    body.innerHTML = '<tr><td colspan="8" class="empty-cell">No completed candle data to analyse.</td></tr>';
    return;
  }
  const names = { M15: "15 minutes", H1: "1 hour", H4: "4 hours", D1: "Daily" };
  for (const timeframe of ["D1", "H4", "H1", "M15"]) {
    const values = indicators[timeframe];
    if (!values) continue;
    const row = document.createElement("tr");
    const cells = [
      names[timeframe],
      values.trend ?? "Unavailable",
      formatPrice(values.ema20),
      formatPrice(values.ema50),
      formatPrice(values.ema200),
      Number.isFinite(values.rsi14) ? values.rsi14.toFixed(1) : "—",
      Number.isFinite(values.macd) ? `${values.macd > 0 ? "+" : ""}${values.macd.toFixed(5)}` : "—",
      formatPrice(values.atr14),
    ];
    cells.forEach((value, index) => {
      const cell = document.createElement("td");
      cell.textContent = value;
      if (index === 1) cell.className = value === "bullish" ? "trend-up" : value === "bearish" ? "trend-down" : "trend-mixed";
      row.append(cell);
    });
    body.append(row);
  }
}

function formatLevels(values) {
  return Array.isArray(values) && values.length ? values.map(formatPrice).join(", ") : "No validated levels";
}

function formatZones(zones) {
  return Array.isArray(zones) && zones.length
    ? zones.map((zone) => `${formatPrice(zone.low)} - ${formatPrice(zone.high)}`).join(", ")
    : "No confirmed zones";
}

function setCanvasState(canvasSelector, emptySelector, candles) {
  const canvas = $(canvasSelector);
  const empty = $(emptySelector);
  if (!canvas || !empty) return;
  const valid = Array.isArray(candles) && candles.length > 1;
  empty.classList.toggle("hidden", valid);
  canvas.classList.toggle("hidden", !valid);
}

function drawCandlestick(canvas, candles) {
  if (!canvas || !candles?.length) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const context = canvas.getContext("2d");
  context.scale(ratio, ratio);
  const width = rect.width;
  const height = rect.height;
  context.clearRect(0, 0, width, height);
  const margin = { top: 13, right: 56, bottom: 24, left: 8 };
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const visible = candles.slice(-75);
  const low = Math.min(...visible.map((candle) => Number(candle.low)));
  const high = Math.max(...visible.map((candle) => Number(candle.high)));
  const padding = Math.max((high - low) * 0.09, 0.0001);
  const min = low - padding;
  const max = high + padding;
  const y = (price) => margin.top + (max - price) / (max - min) * plotHeight;

  context.strokeStyle = "#e5eaf1";
  context.lineWidth = 1;
  context.fillStyle = "#64748b";
  context.font = "11px system-ui, sans-serif";
  context.textAlign = "left";
  for (let index = 0; index <= 4; index += 1) {
    const price = max - (max - min) * index / 4;
    const position = y(price);
    context.beginPath();
    context.moveTo(margin.left, position);
    context.lineTo(width - margin.right + 5, position);
    context.stroke();
    context.fillText(price.toFixed(5), width - margin.right + 9, position + 3);
  }
  const step = plotWidth / visible.length;
  const candleWidth = Math.max(2, Math.min(9, step * 0.62));
  visible.forEach((candle, index) => {
    const x = margin.left + step * index + step / 2;
    const open = Number(candle.open);
    const close = Number(candle.close);
    const bullish = close >= open;
    const forming = candle.forming === true;
    context.strokeStyle = bullish ? "#138a62" : "#d94848";
    context.fillStyle = bullish ? "#138a62" : "#d94848";
    context.lineWidth = 1;
    context.setLineDash(forming ? [2, 2] : []);
    context.beginPath();
    context.moveTo(x, y(Number(candle.high)));
    context.lineTo(x, y(Number(candle.low)));
    context.stroke();
    context.setLineDash([]);
    const bodyTop = Math.min(y(open), y(close));
    const bodyHeight = Math.max(1, Math.abs(y(open) - y(close)));
    if (forming) {
      context.setLineDash([2, 2]);
      context.strokeRect(x - candleWidth / 2, bodyTop, candleWidth, bodyHeight);
      context.setLineDash([]);
    } else {
      context.fillRect(x - candleWidth / 2, bodyTop, candleWidth, bodyHeight);
    }
  });
  const last = visible.at(-1);
  const lastY = y(Number(last.close));
  context.setLineDash([3, 3]);
  context.strokeStyle = "#2457d6";
  context.beginPath();
  context.moveTo(margin.left, lastY);
  context.lineTo(width - margin.right + 5, lastY);
  context.stroke();
  context.setLineDash([]);
  const firstTime = new Date(visible[0].timestamp);
  const lastTime = new Date(last.timestamp);
  context.fillStyle = "#64748b";
  context.textAlign = "left";
  context.fillText(new Intl.DateTimeFormat("en-ZA", {
    timeZone: "Africa/Johannesburg", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
  }).format(firstTime), margin.left, height - 6);
  context.textAlign = "right";
  context.fillText(new Intl.DateTimeFormat("en-ZA", {
    timeZone: "Africa/Johannesburg", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
  }).format(lastTime), width - margin.right, height - 6);
}

function drawCharts() {
  const timeframe = state.timeframe;
  const candles = chartCandles(timeframe);
  const previewCandles = chartCandles("M15");
  setCanvasState("#preview-chart", "#preview-chart-empty", previewCandles);
  setCanvasState("#full-chart", "#full-chart-empty", candles);
  if (previewCandles.length > 1) drawCandlestick($("#preview-chart"), previewCandles);
  if (candles.length > 1) drawCandlestick($("#full-chart"), candles);
  const labels = { M15: "15 minutes", H1: "1 hour", H4: "4 hours", D1: "1 day" };
  setText("#chart-timeframe-title", `GBP/USD · ${labels[timeframe]}`);
}

function chartCandles(timeframe) {
  const closed = state.market?.candles?.[timeframe] ?? [];
  const forming = state.market?.forming?.[timeframe];
  if (!forming || (closed.at(-1) && forming.timestamp <= closed.at(-1).timestamp)) return closed;
  return [...closed, forming];
}

function renderRiskSummary() {
  const todaysTrades = state.trades.filter((trade) => trade.day === southAfricaDate());
  const balance = Number(state.settings.balanceZar);
  setText("#balance-summary", formatZar(balance));
  setText("#risk-summary", formatZar(balance * Number(state.settings.riskPercent) / 100));
  setText("#max-loss-summary", formatZar(balance * Number(state.settings.maxDailyLossPercent) / 100));
  setText("#trades-count-summary", `${todaysTrades.length} / ${state.settings.maxTradesPerDay}`);
}

function populateSettings() {
  const settingsForm = $("#settings-form");
  Object.entries(state.settings).forEach(([name, value]) => {
    const input = settingsForm.elements.namedItem(name);
    if (input) input.value = value;
  });
  const calcForm = $("#calculator-form");
  ["balanceZar", "riskPercent", "spreadPips", "usdZar", "commissionPerStandardLotZar", "minimumUnits", "unitStep"]
    .forEach((name) => {
      const input = calcForm.elements.namedItem(name);
      if (input) input.value = state.settings[name];
    });
  calculateRiskForm();
}

function renderSettings() {
  populateSettings();
  $("#provider-status").textContent = state.streamConnected ? "SIGNALR CONNECTED" : "REST AVAILABLE";
  renderNewsList($("#settings-news-list"), state.news, true);
}

function renderNewsList(container, news, allowDelete = false) {
  container.replaceChildren();
  if (!news.length) {
    const empty = document.createElement("span");
    empty.className = "empty-inline";
    empty.textContent = "No manual events added.";
    container.append(empty);
    return;
  }
  news.forEach((event) => {
    const item = document.createElement("div");
    item.className = allowDelete ? "settings-news-row" : "news-item";
    const currency = document.createElement("span");
    currency.className = "news-currency";
    currency.textContent = event.currency;
    const titleWrap = document.createElement(allowDelete ? "strong" : "div");
    if (allowDelete) titleWrap.textContent = event.title;
    else {
      const title = document.createElement("strong");
      title.textContent = event.title;
      const detail = document.createElement("small");
      detail.textContent = `${event.source ?? "Manual"} · ${event.eventAt ? formatSast(event.eventAt) : "Time not specified"}`;
      titleWrap.append(title, detail);
    }
    const date = document.createElement("small");
    date.textContent = event.eventAt ? formatSast(event.eventAt) : "Time not specified";
    const risk = document.createElement("span");
    risk.className = `risk-tag ${event.risk.toLowerCase()}`;
    risk.textContent = event.risk;
    item.append(currency, titleWrap);
    if (allowDelete) item.append(date);
    item.append(risk);
    if (allowDelete) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "delete-news";
      remove.setAttribute("aria-label", `Remove ${event.title}`);
      remove.textContent = "×";
      remove.addEventListener("click", () => removeNews(event.id));
      item.append(remove);
    }
    container.append(item);
  });
}

function updateNewsViews() {
  renderNewsList($("#news-list"), state.news.filter((event) =>
    !event.eventAt || Date.parse(event.eventAt) >= Date.now() - 24 * 60 * 60_000
  ));
  renderNewsList($("#settings-news-list"), state.news, true);
}

function renderReports() {
  const container = $("#history-list");
  container.replaceChildren();
  if (!state.reports.length) {
    const empty = document.createElement("div");
    empty.className = "panel empty-state";
    empty.textContent = "No saved reports yet. Reports are saved automatically when fresh market analysis is available.";
    container.append(empty);
    return;
  }
  state.reports.forEach(({ day, report }) => {
    const card = document.createElement("article");
    card.className = "panel history-card";
    const date = document.createElement("strong");
    date.className = "history-date";
    date.textContent = day;
    const badge = document.createElement("span");
    const kind = report.recommendation === "BUY" ? "buy" : report.recommendation === "SELL" ? "sell" : "neutral";
    badge.className = `recommendation-badge ${kind}`;
    badge.textContent = report.recommendation ?? "NO TRADE";
    const bias = document.createElement("span");
    bias.className = "history-bias";
    bias.textContent = `${report.direction ?? "Unclear"} / ${report.bias ?? "Neutral"}`;
    const explanation = document.createElement("span");
    explanation.className = "history-copy";
    explanation.textContent = report.reasons?.[0] ?? "No reason recorded.";
    card.append(date, badge, bias, explanation);
    container.append(card);
  });
}

function renderTrades() {
  const container = $("#trade-rows");
  container.replaceChildren();
  const closed = state.trades.filter((trade) => trade.status === "CLOSED");
  const open = state.trades.filter((trade) => trade.status === "OPEN");
  const wins = closed.filter((trade) => Number(trade.pnlZar) > 0).length;
  const totalPnl = closed.reduce((sum, trade) => sum + Number(trade.pnlZar || 0), 0);
  const todaysPnl = closed.filter((trade) => (trade.exitDay ?? trade.day) === southAfricaDate())
    .reduce((sum, trade) => sum + Number(trade.pnlZar || 0), 0);
  setText("#journal-closed", String(closed.length));
  setText("#journal-winrate", closed.length ? `${(wins / closed.length * 100).toFixed(1)}%` : "—");
  setText("#journal-pnl", formatZar(totalPnl));
  $("#journal-pnl").className = totalPnl < 0 ? "pnl-negative" : totalPnl > 0 ? "pnl-positive" : "";
  setText("#journal-open", String(open.length));
  setText("#journal-pnl-today", formatZar(todaysPnl));
  $("#journal-pnl-today").className = todaysPnl < 0 ? "pnl-negative" : todaysPnl > 0 ? "pnl-positive" : "";
  const nowSast = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Johannesburg",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date()).replace(":", ""));
  $("#open-position-warning").classList.toggle("hidden", open.length === 0 || nowSast < 2130);

  if (!state.trades.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 10;
    cell.className = "empty-cell";
    cell.textContent = "No journal entries yet.";
    row.append(cell);
    container.append(row);
    return;
  }
  state.trades.forEach((trade) => {
    const row = document.createElement("tr");
    const values = [
      trade.day,
      trade.side,
      formatPrice(trade.entry),
      formatPrice(trade.stopLoss),
      formatPrice(trade.takeProfit),
      (() => {
        const risk = Math.abs(Number(trade.entry) - Number(trade.stopLoss));
        const reward = Math.abs(Number(trade.takeProfit) - Number(trade.entry));
        return risk > 0 ? `1 : ${(reward / risk).toFixed(2)}` : "—";
      })(),
      wholeNumber.format(trade.units),
    ];
    values.forEach((value) => {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    });
    const exit = document.createElement("td");
    if (trade.status === "CLOSED") {
      exit.textContent = `${formatPrice(trade.exitPrice)} · ${formatZar(trade.pnlZar)}`;
      exit.className = Number(trade.pnlZar) < 0 ? "pnl-negative" : "pnl-positive";
    } else {
      const close = document.createElement("button");
      close.type = "button";
      close.className = "close-trade-button";
      close.textContent = "Record exit";
      close.addEventListener("click", () => closeTrade(trade));
      exit.append(close);
    }
    row.append(exit);
    const status = document.createElement("td");
    status.textContent = trade.status;
    row.append(status);
    const notes = document.createElement("td");
    notes.textContent = trade.notes || "—";
    row.append(notes);
    container.append(row);
  });
  setText("#today-label", todayLabel());
}

function calculateRiskForm() {
  const form = $("#calculator-form");
  if (!form) return;
  const values = Object.fromEntries(new FormData(form).entries());
  const numbers = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Number(value)]));
  setText("#calc-risk-budget", formatZar(numbers.balanceZar * numbers.riskPercent / 100));
  setText("#calc-minimum", `${wholeNumber.format(numbers.minimumUnits || 0)} units`);
  setText("#calc-min-lots", (Number(numbers.minimumUnits || 0) / 100_000).toFixed(3));
  if (!numbers.stopPips || !numbers.usdZar || !numbers.minimumUnits || !numbers.unitStep) {
    setText("#risk-result-state", "Enter a planned stop");
    $("#risk-result-state").className = "risk-result-state";
    setText("#calc-cost-pips", "—");
    setText("#calc-units", "—");
    setText("#calc-lots", "—");
    setText("#calc-risk-zar", "—");
    setText("#calc-explanation", "Enter all trade and broker assumptions to calculate the maximum size.");
    return;
  }
  try {
    const result = calculatePositionRisk(numbers);
    setText("#calc-cost-pips", `${result.costAdjustedPips.toFixed(2)} pips`);
    if (result.positionTooLarge) {
      setText("#risk-result-state", "NO TRADE — POSITION SIZE TOO LARGE");
      $("#risk-result-state").className = "risk-result-state blocked";
      setText("#calc-units", "0 units");
      setText("#calc-lots", "0.000");
      setText("#calc-risk-zar", "Broker minimum exceeds budget");
      setText("#calc-explanation", `Your ${formatZar(result.riskBudgetZar)} risk budget cannot support the broker minimum after estimated trading costs.`);
    } else {
      setText("#risk-result-state", "Within risk budget");
      $("#risk-result-state").className = "risk-result-state safe";
      setText("#calc-units", `${wholeNumber.format(result.units)} units`);
      setText("#calc-lots", (result.units / 100_000).toFixed(3));
      setText("#calc-risk-zar", formatZar(result.estimatedRiskZar));
      setText("#calc-explanation", `Estimated risk stays within ${formatZar(result.riskBudgetZar)}. Position size is rounded down to the broker's unit increment.`);
    }
  } catch (cause) {
    setText("#risk-result-state", "Check your inputs");
    $("#risk-result-state").className = "risk-result-state blocked";
    setText("#calc-units", "—");
    setText("#calc-lots", "—");
    setText("#calc-risk-zar", "—");
    setText("#calc-explanation", cause.message);
  }
}

async function submitSettings(event) {
  event.preventDefault();
  const raw = Object.fromEntries(new FormData(event.currentTarget).entries());
  const settings = { manualNewsNote: raw.manualNewsNote.trim() };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key !== "manualNewsNote") settings[key] = Number(raw[key]);
  }
  try {
    state.settings = await api("/settings", { method: "PUT", body: JSON.stringify(settings) });
    populateSettings();
    renderRiskSummary();
    $("#settings-message").className = "notice notice-info";
    $("#settings-message").textContent = "Settings saved.";
  } catch (cause) {
    $("#settings-message").className = "notice notice-warning";
    $("#settings-message").textContent = cause.message;
  }
}

function submitCalculator(event) {
  event.preventDefault();
  calculateRiskForm();
}

function openTradeForm() {
  const form = $("#trade-form");
  form.classList.remove("hidden");
  if (["BUY", "SELL"].includes(state.analysis?.recommendation) && state.analysis.entryZone && state.analysis.risk?.units) {
    const side = form.elements.namedItem("side");
    side.value = state.analysis.recommendation;
    form.elements.namedItem("entry").value = ((state.analysis.entryZone.low + state.analysis.entryZone.high) / 2).toFixed(5);
    form.elements.namedItem("stopLoss").value = Number(state.analysis.stopLoss).toFixed(5);
    form.elements.namedItem("takeProfit").value = Number(state.analysis.takeProfit).toFixed(5);
    form.elements.namedItem("units").value = String(state.analysis.risk.units);
  }
  form.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function submitTrade(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const raw = Object.fromEntries(new FormData(form).entries());
  const trade = {
    side: raw.side,
    entry: Number(raw.entry),
    stopLoss: Number(raw.stopLoss),
    takeProfit: Number(raw.takeProfit),
    units: Number(raw.units),
    notes: raw.notes.trim(),
  };
  try {
    const saved = await api("/trades", { method: "POST", body: JSON.stringify(trade) });
    state.trades.unshift(saved);
    form.reset();
    form.classList.add("hidden");
    renderTrades();
    renderRiskSummary();
    showToast("Trade journal entry saved. No order was placed.");
  } catch (cause) {
    showToast(cause.message);
  }
}

async function closeTrade(trade) {
  const value = window.prompt(`Enter the actual GBP/USD exit price for this ${trade.side} position:`);
  if (value === null) return;
  const exitPrice = Number(value);
  if (!Number.isFinite(exitPrice) || exitPrice <= 0) {
    showToast("Enter a valid exit price.");
    return;
  }
  try {
    await api("/trades", { method: "PATCH", body: JSON.stringify({ id: trade.id, exitPrice }) });
    await refreshAll();
    showToast("Exit and estimated ZAR profit/loss recorded.");
  } catch (cause) {
    showToast(cause.message);
  }
}

async function submitNews(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const raw = Object.fromEntries(new FormData(form).entries());
  const eventAt = raw.eventAt ? new Date(`${raw.eventAt}:00+02:00`).toISOString() : null;
  try {
    const saved = await api("/news", {
      method: "POST",
      body: JSON.stringify({ currency: raw.currency, title: raw.title, eventAt, risk: raw.risk }),
    });
    state.news.push(saved);
    state.news.sort((a, b) => Date.parse(a.eventAt ?? "9999-12-31") - Date.parse(b.eventAt ?? "9999-12-31"));
    form.reset();
    updateNewsViews();
    showToast("Manual event saved. Verify the event and time independently.");
  } catch (cause) {
    showToast(cause.message);
  }
}

async function removeNews(id) {
  try {
    await api(`/news?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    state.news = state.news.filter((event) => event.id !== id);
    updateNewsViews();
    showToast("Manual event removed.");
  } catch (cause) {
    showToast(cause.message);
  }
}

function formatZarMinor(amountMinor) {
  return new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR" })
    .format(amountMinor / 100);
}

function renderPublicPlans(plans) {
  const target = $("#public-plan-grid");
  target.replaceChildren();
  state.publicPlans = plans;
  for (const plan of plans) {
    const article = document.createElement("article");
    article.className = "public-plan";
    if (plan.planKey === "annual") article.classList.add("public-plan-featured");

    const eyebrow = document.createElement("p");
    eyebrow.className = "eyebrow";
    eyebrow.textContent = plan.intervalMonths === 1
      ? "MONTH TO MONTH"
      : `${plan.intervalMonths}-MONTH ACCESS`;
    const heading = document.createElement("h3");
    heading.textContent = plan.name;
    const price = document.createElement("p");
    price.className = "plan-price";
    const interval = plan.intervalMonths === 12 ? "year" : plan.intervalMonths === 1 ? "month" : `${plan.intervalMonths} months`;
    price.textContent = Number.isSafeInteger(plan.amountMinor) && plan.amountMinor > 0
      ? `${formatZarMinor(plan.amountMinor)} / ${interval}`
      : "Price to be configured";
    const description = document.createElement("p");
    description.className = "plan-description";
    description.textContent = plan.description;
    const features = document.createElement("ul");
    for (const feature of plan.features) {
      const item = document.createElement("li");
      item.textContent = feature;
      features.append(item);
    }
    const checkout = document.createElement("button");
    checkout.className = `button ${plan.planKey === "annual" ? "button-primary" : "button-secondary"}`;
    checkout.type = "button";
    checkout.textContent = `Choose ${plan.name}`;
    checkout.addEventListener("click", () => {
      state.selectedPlanKey = plan.planKey;
      $$(".public-plan").forEach((item) => item.classList.toggle("public-plan-selected", item === article));
      $("#public-selected-plan").textContent = `${plan.name} · ${formatZarMinor(plan.amountMinor)} / ${interval}`;
      $("#public-checkout-form").classList.remove("hidden");
      $("#public-checkout-submit").disabled = !plan.checkoutEnabled;
      $("#public-checkout-submit").textContent = plan.checkoutEnabled
        ? `Continue to ${plan.name} checkout`
        : "Checkout unavailable";
      const message = $("#public-checkout-message");
      if (plan.checkoutEnabled) {
        message.classList.add("hidden");
      } else {
        message.textContent = "Checkout is not configured at this time. No payment can be started.";
        message.className = "notice notice-warning";
      }
    });
    article.append(eyebrow, heading, price, description, features, checkout);
    target.append(article);
  }
  if (!plans.length) {
    const message = document.createElement("p");
    message.className = "public-plan-notice";
    message.textContent = "There are no plans currently available.";
    target.append(message);
  }

  const monthly = plans.find((plan) => plan.planKey === "monthly");
  const annual = plans.find((plan) => plan.planKey === "annual");
  const savings = $("#public-annual-savings");
  if (monthly?.amountMinor > 0 && annual?.amountMinor > 0 && monthly.intervalMonths === 1 && annual.intervalMonths === 12) {
    const annualEquivalent = monthly.amountMinor * 12;
    const difference = annualEquivalent - annual.amountMinor;
    if (difference > 0) {
      savings.textContent = `The annual plan costs ${formatZarMinor(difference)} less than twelve monthly payments at the current listed prices.`;
      savings.classList.remove("hidden");
      return;
    }
  }
  savings.classList.add("hidden");
}

async function loadPublicDetails() {
  try {
    const [plans, settings] = await Promise.all([api("/plans"), api("/site-config")]);
    renderPublicPlans(plans);
    $("#public-business-name").textContent = settings.business_name || "Operator identity will be published before enrollment opens.";
    const checkoutReady = plans.some((plan) => plan.checkoutEnabled);
    $("#public-checkout-availability").textContent = checkoutReady
      ? "Payments are processed by Paystack. Account access is granted only after independent server-side verification."
      : "Checkout, renewals, payment collection and customer activation are disabled. No payment will be requested from this page.";
    const contact = settings.support_contact ?? "";
    const target = $("#public-contact");
    target.replaceChildren();
    if (!contact) {
      target.textContent = "Business identity and support contact will be published before enrollment opens.";
      return;
    }
    const link = document.createElement("a");
    link.textContent = contact;
    link.href = contact.includes("@") ? `mailto:${contact}` : contact;
    target.append(link);
  } catch (cause) {
    $("#public-status").textContent = `Plan information is temporarily unavailable: ${cause.message}`;
  }
}

async function submitPublicCheckout(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $("#public-checkout-submit");
  if (!state.selectedPlanKey) {
    $("#public-checkout-message").textContent = "Choose a plan before continuing.";
    $("#public-checkout-message").className = "notice notice-warning";
    return;
  }
  button.disabled = true;
  try {
    if (!state.checkoutCustomerReady) {
      button.textContent = "Creating account…";
      const registration = await api("/auth/register", {
        method: "POST",
        body: JSON.stringify({
          email: form.elements.email.value,
          password: form.elements.password.value,
        }),
      });
      const customer = registration.user;
      state.checkoutCustomerReady = true;
      state.checkoutCustomerId = customer.id;
      state.checkoutCustomerUsername = customer.username;
      form.elements.password.value = "";
      form.elements.password.required = false;
      form.elements.password.closest("label").classList.add("hidden");
      form.elements.email.value = customer.email;
      form.elements.email.readOnly = true;
      $("#public-checkout-password-label").textContent = "Password";
      $("#public-checkout-message").textContent =
        `Your account username is ${customer.username}. Save it for future sign-in. Preparing checkout for this account…`;
      $("#public-checkout-message").className = "notice notice-info";
    } else {
      const { user } = await api("/auth/me");
      if (user.id !== state.checkoutCustomerId) {
        throw new Error("Sign in with the account created for this checkout before retrying.");
      }
    }
    button.textContent = "Preparing secure checkout…";
    const checkout = await api("/billing/checkout", {
      method: "POST",
      body: JSON.stringify({
        planKey: state.selectedPlanKey,
        acceptedTerms: form.elements.acceptedTerms.checked,
        acceptedRisk: form.elements.acceptedRisk.checked,
      }),
    });
    window.location.assign(checkout.checkoutUrl);
  } catch (cause) {
    const message = $("#public-checkout-message");
    message.textContent = state.checkoutCustomerReady
      ? `Your account is ready (username: ${state.checkoutCustomerUsername}), but checkout could not start: ${cause.message} You can retry without registering again.`
      : cause.message;
    message.className = "notice notice-warning";
    button.disabled = !state.publicPlans?.some(
      (plan) => plan.planKey === state.selectedPlanKey && plan.checkoutEnabled,
    );
    button.textContent = state.checkoutCustomerReady
      ? "Retry secure checkout"
      : "Continue to checkout";
  }
}

async function handlePaymentReturn(reference) {
  showLanding();
  const status = $("#public-status");
  status.textContent = "Checking payment with the provider. A browser redirect alone does not activate an account.";
  try {
    let result = await api("/billing/confirm", {
      method: "POST",
      body: JSON.stringify({ reference }),
    });
    if (result.status === "pending") {
      status.textContent = "Payment is still processing. Waiting for the verified provider update…";
      const deadline = Date.now() + PAYMENT_STATUS_POLL_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, PAYMENT_STATUS_POLL_INTERVAL_MS));
        result = await api("/billing/status", {
          method: "POST",
          body: JSON.stringify({ reference }),
        });
        if (result.status !== "pending") break;
      }
    }
    if (result.status === "pending") {
      status.textContent = "Payment is still processing. Do not pay again; this page will not grant access until payment is verified. You can refresh to check again.";
      return;
    }
    if (result.status === "failed") {
      status.textContent = "The payment provider reports that this payment failed. No account access was granted.";
      return;
    }
    if (result.status === "refunded" || result.status === "disputed") {
      status.textContent = `The payment status is ${result.status}. No account access was granted. Contact support if you need help.`;
      return;
    }
    const { user } = await api("/auth/me");
    showApplication(user);
    history.replaceState(null, "", `${location.pathname}#billing`);
  } catch (cause) {
    status.textContent = `Payment confirmation could not be completed: ${cause.message}`;
  }
}

async function submitActivation(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const result = await api("/auth/activate", {
      method: "POST",
      body: JSON.stringify(Object.fromEntries(new FormData(form).entries())),
    });
    form.reset();
    showApplication(result.user);
  } catch (cause) {
    $("#activation-message").textContent = cause.message;
    $("#activation-message").className = "notice notice-warning";
    button.disabled = false;
  }
}

async function loadBillingData() {
  if (!state.user) return;
  try {
    const billing = await api("/billing");
    const subscription = billing.subscription;
    $("#billing-plan-name").textContent = subscription?.planName ?? "No subscription";
    $("#billing-status").textContent = subscription?.status ?? "No subscription";
    $("#billing-interval").textContent = subscription
      ? `${subscription.intervalMonths} month${subscription.intervalMonths === 1 ? "" : "s"}`
      : "—";
    $("#billing-amount").textContent = subscription ? formatZarMinor(subscription.amountMinor) : "—";
    $("#billing-period-start").textContent = adminDate(subscription?.periodStart);
    $("#billing-period-end").textContent = adminDate(subscription?.periodEnd);
    $("#billing-cancellation").textContent = subscription?.cancelAtPeriodEnd
      ? "Renewal cancelled; access remains until the paid period ends."
      : subscription?.status === "active" ? "Renewal enabled." : "—";
    const active = subscription?.status === "active";
    $("#billing-cancel").disabled = !active || subscription.cancelAtPeriodEnd;
    $("#billing-reactivate").disabled = !subscription?.cancelAtPeriodEnd || subscription.status !== "active";
    $("#billing-checkout-submit").disabled = !billing.checkoutEnabled || active;
    $("#billing-checkout-submit").textContent = billing.checkoutEnabled
      ? active ? "An active plan is already in place" : "Continue to secure checkout"
      : "Checkout unavailable";
    const target = $("#billing-payments-body");
    target.replaceChildren();
    if (!billing.payments.length) {
      adminEmptyRow(target, "No payments recorded.", 6);
    } else {
      for (const payment of billing.payments) {
        const row = document.createElement("tr");
        adminCell(row, payment.reference);
        adminCell(row, payment.planKey);
        adminCell(row, formatZarMinor(payment.amountMinor));
        adminCell(row, payment.status);
        adminCell(row, adminDate(payment.createdAt));
        adminCell(row, adminDate(payment.verifiedAt));
        target.append(row);
      }
    }
    $("#billing-message").classList.add("hidden");
  } catch (cause) {
    if (cause.status === 401) showAuth("Sign in to manage billing.");
    else {
      $("#billing-message").textContent = `Could not load billing details: ${cause.message}`;
      $("#billing-message").className = "notice notice-warning";
    }
  }
}

async function submitBillingCheckout(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $("#billing-checkout-submit");
  button.disabled = true;
  button.textContent = "Preparing secure checkout…";
  try {
    const checkout = await api("/billing/checkout", {
      method: "POST",
      body: JSON.stringify({
        planKey: form.elements.planKey.value,
        acceptedTerms: form.elements.acceptedTerms.checked,
        acceptedRisk: form.elements.acceptedRisk.checked,
      }),
    });
    window.location.assign(checkout.checkoutUrl);
  } catch (cause) {
    $("#billing-message").textContent = cause.message;
    $("#billing-message").className = "notice notice-warning";
    button.disabled = false;
    button.textContent = "Continue to secure checkout";
  }
}

async function updateBillingSubscription(action) {
  const button = action === "cancel" ? $("#billing-cancel") : $("#billing-reactivate");
  button.disabled = true;
  try {
    await api("/billing/subscription", {
      method: "POST",
      body: JSON.stringify({ action }),
    });
    await loadBillingData();
  } catch (cause) {
    $("#billing-message").textContent = cause.message;
    $("#billing-message").className = "notice notice-warning";
    button.disabled = false;
  }
}

function showAdminMessage(message, kind = "info") {
  const target = $("#admin-message");
  target.textContent = message;
  target.className = `notice ${kind === "error" ? "notice-warning" : "notice-info"}`;
}

function adminDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("en-ZA", {
      timeZone: "Africa/Johannesburg",
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date)
    : "—";
}

function adminCell(row, value) {
  const cell = document.createElement("td");
  cell.textContent = value == null || value === "" ? "—" : String(value);
  row.append(cell);
  return cell;
}

function adminEmptyRow(target, message, columns) {
  target.replaceChildren();
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = columns;
  cell.textContent = message;
  row.append(cell);
  target.append(row);
}

function renderAdminPlans(plans) {
  const target = $("#admin-plan-list");
  target.replaceChildren();
  for (const plan of plans) {
    const form = document.createElement("form");
    form.className = "admin-plan";
    form.dataset.planKey = plan.planKey;
    const heading = document.createElement("h3");
    heading.textContent = `${plan.name} · ${plan.planKey} · v${plan.version}`;
    form.append(heading);

    const fields = document.createElement("div");
    fields.className = "admin-new-plan-fields";
    const addField = (title, name, value, type = "text", attributes = {}) => {
      const label = document.createElement("label");
      label.textContent = title;
      const input = document.createElement("input");
      input.name = name;
      input.type = type;
      input.value = value;
      for (const [key, attributeValue] of Object.entries(attributes)) input.setAttribute(key, attributeValue);
      label.append(input);
      fields.append(label);
    };
    addField("Display name", "name", plan.name, "text", { maxlength: "80", required: "" });
    addField("Billing interval (months)", "intervalMonths", String(plan.intervalMonths), "number", { min: "1", max: "36", step: "1", required: "" });
    addField("Price (ZAR)", "price", plan.amountMinor == null ? "" : (plan.amountMinor / 100).toFixed(2), "number", { min: "0.01", step: "0.01" });
    form.append(fields);

    const descriptionLabel = document.createElement("label");
    descriptionLabel.textContent = "Description";
    const description = document.createElement("input");
    description.name = "description";
    description.maxLength = 240;
    description.required = true;
    description.value = plan.description;
    descriptionLabel.append(description);
    form.append(descriptionLabel);

    const featureLabel = document.createElement("label");
    featureLabel.textContent = "Included features";
    const features = document.createElement("textarea");
    features.name = "features";
    features.rows = 4;
    features.maxLength = 2400;
    features.value = plan.features.join("\n");
    featureLabel.append(features);
    form.append(featureLabel);

    const enabledLabel = document.createElement("label");
    enabledLabel.className = "admin-checkbox";
    const enabled = document.createElement("input");
    enabled.name = "enabled";
    enabled.type = "checkbox";
    enabled.checked = plan.enabled;
    enabledLabel.append(enabled, document.createTextNode("Show this plan publicly"));
    form.append(enabledLabel);

    const save = document.createElement("button");
    save.className = "button button-secondary";
    save.type = "submit";
    save.textContent = "Save plan";
    form.append(save);
    target.append(form);
  }
}

function renderAdminCustomers(customers) {
  const target = $("#admin-customers-body");
  target.replaceChildren();
  if (!customers.length) return adminEmptyRow(target, "No customers found.", 6);
  for (const customer of customers) {
    const row = document.createElement("tr");
    adminCell(row, customer.username);
    adminCell(row, customer.email);
    adminCell(row, customer.status);
    adminCell(row, customer.subscriptionStatus
      ? `${customer.planKey ?? "Plan"} · ${customer.subscriptionStatus}`
      : "No subscription");
    adminCell(row, adminDate(customer.periodEnd));
    const action = adminCell(row, "");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button button-quiet";
    button.dataset.customerId = customer.id;
    button.dataset.customerStatus = customer.status === "active" ? "suspended" : "active";
    button.textContent = customer.status === "active" ? "Suspend" : "Reactivate";
    action.append(button);
    target.append(row);
  }
}

function renderAdminSubscriptions(subscriptions) {
  const target = $("#admin-subscriptions-body");
  target.replaceChildren();
  if (!subscriptions.length) return adminEmptyRow(target, "No subscription records.", 5);
  for (const subscription of subscriptions) {
    const row = document.createElement("tr");
    adminCell(row, subscription.email ?? subscription.username ?? "Pending activation");
    adminCell(row, subscription.planKey);
    adminCell(row, subscription.status);
    adminCell(row, adminDate(subscription.periodEnd));
    adminCell(row, adminDate(subscription.createdAt));
    target.append(row);
  }
}

function renderAdminPayments(payments) {
  const target = $("#admin-payments-body");
  target.replaceChildren();
  if (!payments.length) return adminEmptyRow(target, "No payment records.", 8);
  for (const payment of payments) {
    const row = document.createElement("tr");
    adminCell(row, payment.email);
    adminCell(row, payment.reference);
    adminCell(row, payment.planKey);
    adminCell(row, formatZarMinor(payment.amountMinor));
    adminCell(row, payment.status);
    adminCell(row, Number.isSafeInteger(payment.refundAmountMinor) && payment.refundAmountMinor > 0
      ? formatZarMinor(payment.refundAmountMinor)
      : "—");
    const receiptCell = adminCell(row, "");
    if (typeof payment.receiptUrl === "string") {
      try {
        const receiptUrl = new URL(payment.receiptUrl);
        if (receiptUrl.protocol === "https:") {
          const link = document.createElement("a");
          link.href = receiptUrl.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = "View receipt";
          receiptCell.append(link);
        }
      } catch {
        receiptCell.textContent = "—";
      }
    }
    adminCell(row, adminDate(payment.createdAt));
    target.append(row);
  }
}

function renderAdminWebhooks(events) {
  const target = $("#admin-webhooks-body");
  target.replaceChildren();
  if (!events.length) return adminEmptyRow(target, "No webhook events.", 4);
  for (const event of events) {
    const row = document.createElement("tr");
    adminCell(row, event.eventType);
    adminCell(row, event.reference);
    adminCell(row, event.result);
    adminCell(row, adminDate(event.createdAt));
    target.append(row);
  }
}

function renderAdminAudit(events) {
  const target = $("#admin-audit-body");
  target.replaceChildren();
  if (!events.length) return adminEmptyRow(target, "No administrator actions recorded.", 4);
  for (const event of events) {
    const row = document.createElement("tr");
    adminCell(row, adminDate(event.createdAt));
    adminCell(row, event.actor);
    adminCell(row, event.action);
    adminCell(row, event.subjectId ?? "—");
    target.append(row);
  }
}

async function loadAdminCustomers() {
  const form = $("#admin-customer-search-form");
  const values = new FormData(form);
  const params = new URLSearchParams();
  if (values.get("q")) params.set("q", values.get("q").trim());
  if (values.get("status")) params.set("status", values.get("status"));
  const customers = await api(`/admin/customers?${params}`);
  renderAdminCustomers(customers);
}

async function loadAdminData() {
  if (state.user?.role !== "admin") return false;
  try {
    const [summary, plans, settings, customers, subscriptions, payments, webhooks, audit] = await Promise.all([
      api("/admin/summary"),
      api("/admin/plans"),
      api("/admin/site-settings"),
      api("/admin/customers"),
      api("/admin/subscriptions"),
      api("/admin/payments"),
      api("/admin/webhooks"),
      api("/admin/audit"),
    ]);
    $("#admin-customer-count").textContent = summary.customers;
    $("#admin-suspended-count").textContent = summary.suspended_customers;
    $("#admin-active-count").textContent = summary.active_subscriptions;
    $("#admin-pending-count").textContent = summary.pending_payments;
    $("#admin-expired-count").textContent = summary.expired_subscriptions;
    $("#admin-cancelled-count").textContent = summary.cancelled_subscriptions;
    $("#admin-webhook-failures").textContent = summary.failed_webhooks;
    $("#admin-revenue-month").textContent = formatZarMinor(summary.revenue_month_minor);
    $("#admin-revenue-year").textContent = formatZarMinor(summary.revenue_year_minor);
    $("#admin-refunds-month").textContent = formatZarMinor(summary.refunds_month_minor);
    $("#admin-failed-payments").textContent = summary.failed_payments;
    $("#admin-upcoming-renewals").textContent = summary.upcoming_renewals;
    renderAdminPlans(plans);
    $("#admin-site-form").elements.businessName.value = settings.business_name ?? "";
    $("#admin-site-form").elements.supportContact.value = settings.support_contact ?? "";
    renderAdminCustomers(customers);
    renderAdminSubscriptions(subscriptions);
    renderAdminPayments(payments);
    renderAdminWebhooks(webhooks);
    renderAdminAudit(audit);
    $("#admin-message").classList.add("hidden");
    return true;
  } catch (cause) {
    showAdminMessage(`Could not load administration data: ${cause.message}`, "error");
    return false;
  }
}

async function saveAdminPlans(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const price = form.elements.price.value.trim();
  const amountMinor = price ? Math.round(Number(price) * 100) : null;
  const planKey = form.dataset.planKey;
  const body = {
    name: form.elements.name.value,
    description: form.elements.description.value,
    intervalMonths: Number(form.elements.intervalMonths.value),
    amountMinor,
    enabled: form.elements.enabled.checked,
    features: form.elements.features.value.split("\n").map((item) => item.trim()).filter(Boolean),
  };
  try {
    await api(`/admin/plans/${encodeURIComponent(planKey)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
  } catch (cause) {
    showAdminMessage(`Could not save the ${planKey} plan: ${cause.message}`, "error");
    return;
  }
  if (!await loadAdminData()) return;
  showAdminMessage("Plan saved as a new version. Existing subscriptions retain their accepted price.");
}

async function saveNewAdminPlan(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const price = form.elements.price.value.trim();
  const amountMinor = price ? Math.round(Number(price) * 100) : null;
  const body = {
    planKey: form.elements.planKey.value.trim(),
    name: form.elements.name.value,
    intervalMonths: Number(form.elements.intervalMonths.value),
    amountMinor,
    description: form.elements.description.value,
    enabled: form.elements.enabled.checked,
    features: form.elements.features.value.split("\n").map((item) => item.trim()).filter(Boolean),
  };
  try {
    await api("/admin/plans", { method: "POST", body: JSON.stringify(body) });
    form.reset();
    form.elements.intervalMonths.value = "1";
    form.elements.enabled.checked = true;
    if (!await loadAdminData()) return;
    showAdminMessage("Plan added and versioned. Checkout remains disabled.");
  } catch (cause) {
    showAdminMessage(`Could not add plan: ${cause.message}`, "error");
  }
}

async function saveAdminSiteSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api("/admin/site-settings", {
      method: "PUT",
      body: JSON.stringify({
        businessName: form.elements.businessName.value,
        supportContact: form.elements.supportContact.value,
      }),
    });
    if (!await loadAdminData()) return;
    showAdminMessage("Public business and support details saved.");
  } catch (cause) {
    showAdminMessage(`Could not save public details: ${cause.message}`, "error");
  }
}

async function submitLogin(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = Object.fromEntries(new FormData(form).entries());
  try {
    const result = await api("/auth/login", { method: "POST", body: JSON.stringify(body) });
    form.reset();
    showApplication(result.user);
  } catch (cause) {
    showAuthMessage(cause.message);
  }
}

async function submitInitialAdmin(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = Object.fromEntries(new FormData(form).entries());
  try {
    const result = await api("/auth/setup", { method: "POST", body: JSON.stringify(body) });
    form.reset();
    showApplication(result.user);
  } catch (cause) {
    showAuthMessage(cause.message);
  }
}

async function logout() {
  try {
    await api("/auth/logout", { method: "POST", body: "{}" });
  } catch (cause) {
    showToast(`Could not confirm server logout: ${cause.message}`);
  }
  state.user = null;
  state.checkoutCustomerReady = false;
  state.checkoutCustomerId = null;
  state.checkoutCustomerUsername = null;
  state.market = null;
  state.analysis = null;
  history.replaceState(null, "", location.pathname);
  showLanding();
}

async function initialize() {
  initializeCookiePreferences();
  $("#today-label").textContent = todayLabel();
  $("#analysis-date").textContent = todayLabel();
  displaySession();
  setInterval(displaySession, 30_000);
  window.addEventListener("resize", () => {
    syncNavigationAccessibility();
    syncMobileNavigation($(".page.active")?.id.replace("page-", "") ?? "dashboard");
    requestAnimationFrame(drawCharts);
  });
  syncNavigationAccessibility();
  window.addEventListener("hashchange", () => {
    if (state.user) navigate(location.hash.slice(1), { historyMode: "replace" });
  });
  $$(".nav-link[data-page], [data-page]:not(.nav-link)").forEach((button) =>
    button.addEventListener("click", () => navigate(button.dataset.page))
  );
  $$(".timeframe").forEach((button) => button.addEventListener("click", () => {
    state.timeframe = button.dataset.timeframe;
    $$(".timeframe").forEach((item) => item.classList.toggle("active", item === button));
    drawCharts();
  }));
  $("#public-login-button").addEventListener("click", () => showAuth());
  $("#back-to-public-site").addEventListener("click", showLanding);
  $("#login-form").addEventListener("submit", submitLogin);
  $("#initial-admin-form").addEventListener("submit", submitInitialAdmin);
  $("#activation-form").addEventListener("submit", submitActivation);
  $("#public-checkout-form").addEventListener("submit", submitPublicCheckout);
  $("#billing-checkout-form").addEventListener("submit", submitBillingCheckout);
  $("#billing-refresh").addEventListener("click", loadBillingData);
  $("#billing-cancel").addEventListener("click", () => updateBillingSubscription("cancel"));
  $("#billing-reactivate").addEventListener("click", () => updateBillingSubscription("reactivate"));
  $("#admin-plan-list").addEventListener("submit", saveAdminPlans);
  $("#admin-new-plan-form").addEventListener("submit", saveNewAdminPlan);
  $("#admin-site-form").addEventListener("submit", saveAdminSiteSettings);
  $("#admin-customer-search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    loadAdminCustomers().catch((cause) => showAdminMessage(`Customer search failed: ${cause.message}`, "error"));
  });
  $("#admin-refresh").addEventListener("click", loadAdminData);
  $("#admin-customers-body").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-customer-id]");
    if (!button) return;
    button.disabled = true;
    try {
      await api(`/admin/customers/${button.dataset.customerId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: button.dataset.customerStatus }),
      });
      if (!await loadAdminData()) {
        button.disabled = false;
        return;
      }
      showAdminMessage("Customer status updated.");
    } catch (cause) {
      showAdminMessage(`Could not update customer: ${cause.message}`, "error");
      button.disabled = false;
    }
  });
  $("#refresh-button").addEventListener("click", refreshAll);
  setInterval(() => {
    if (state.user) refreshAll({ includeMarket: !state.streamConnected });
  }, 5 * 60_000);
  setInterval(() => {
    if (state.user && state.streamConnected && state.market?.freshness === "LIVE" &&
        Date.now() - Date.parse(state.market.quoteTimestamp ?? "") > 5 * 60_000) {
      refreshMarketData();
    }
  }, 30_000);
  setInterval(() => {
    if (state.user && state.streamConnected) refreshMarketData();
  }, 15 * 60_000);
  $("#logout-button").addEventListener("click", logout);
  $("#menu-button").addEventListener("click", toggleMobileNavigation);
  $("#mobile-nav-more").addEventListener("click", toggleMobileNavigation);
  $("#sidebar-backdrop").addEventListener("click", () => closeMobileNavigation(true));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && $("#sidebar").classList.contains("open")) closeMobileNavigation(true);
  });
  $("#settings-form").addEventListener("submit", submitSettings);
  $("#calculator-form").addEventListener("input", calculateRiskForm);
  $("#calculator-form").addEventListener("submit", submitCalculator);
  $("#open-trade-form-button").addEventListener("click", openTradeForm);
  $("#close-trade-form").addEventListener("click", () => $("#trade-form").classList.add("hidden"));
  $("#trade-form").addEventListener("submit", submitTrade);
  $("#news-form").addEventListener("submit", submitNews);
  const query = new URLSearchParams(location.search);
  const activationToken = new URLSearchParams(location.hash.slice(1)).get("activate");
  if (activationToken) {
    history.replaceState(null, "", location.pathname);
    $("#public-site").classList.add("hidden");
    $("#auth-screen").classList.add("hidden");
    $("#application").classList.add("hidden");
    $("#activation-screen").classList.remove("hidden");
    $("#activation-form").elements.token.value = activationToken;
    return;
  }
  const paymentReference = query.get("reference") ?? query.get("trxref");
  if (query.get("payment") === "return" && paymentReference) {
    void handlePaymentReturn(paymentReference);
    return;
  }
  try {
    const result = await api("/auth/me");
    showApplication(result.user);
  } catch (cause) {
    if (cause.status === 401) showLanding();
    else showAuth(cause.message);
  }
}

initialize();
