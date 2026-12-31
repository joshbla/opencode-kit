// Session context header ring, narrow-header usage popover, and Context tab ring.
// Unlike Desktop 2.6.7's native Rust `scan_usage_range`, this skips all-zero assistant steps
// (such as Gemini lead follow-on tool-call steps with no model request) by holding the last
// non-zero reading in memory and verifying backward through `/api/session/:id/message` up to
// the active revert boundary and latest completed compaction.

const ui = require("@opencode/ui");

const MAX_CACHED_SESSIONS = 64;
const SCAN_PAGE_LIMIT = 50;
const MAX_SCAN_PAGES = 10;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;
const MAX_RETRY_ATTEMPTS = 4;

const indicator = {};
/** @type {Map<string, any>} */
const sessionCache = new Map();

function nonNeg(v) {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function rawSessionUsageTotal(u) {
    if (!u) return 0;
    return nonNeg(u.input) + nonNeg(u.output) + nonNeg(u.reasoning) + nonNeg(u.cacheRead) + nonNeg(u.cacheWrite);
}

function messageTokenTotal(t) {
    if (!t || typeof t !== "object") return 0;
    const cache = t.cache && typeof t.cache === "object" ? t.cache : null;
    const cacheRead = cache ? nonNeg(cache.read) : nonNeg(t.cacheRead);
    const cacheWrite = cache ? nonNeg(cache.write) : nonNeg(t.cacheWrite);
    return nonNeg(t.input) + nonNeg(t.output) + nonNeg(t.reasoning) + cacheRead + cacheWrite;
}

function cacheKey(s) {
    const server = s && typeof s.serverId === "string" && s.serverId !== "" ? s.serverId : "local";
    return `${server}\n${s.id}`;
}

function usageScanKey(s) {
    return typeof s.usageMessageId === "string" && s.usageMessageId !== "" ? s.usageMessageId : "__no_msg__";
}

function clearRetryTimer(entry) {
    if (entry.retryTimer !== null) {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
    }
}

function getEntry(key) {
    let entry = sessionCache.get(key);
    if (entry !== undefined) {
        sessionCache.delete(key);
        sessionCache.set(key, entry);
        return entry;
    }
    entry = {
        generation: 0,
        lastPositive: null,
        verified: null,
        latestKey: null,
        inFlightKey: null,
        pending: null,
        retryKey: null,
        retryAttempts: 0,
        retryTimer: null,
    };
    sessionCache.set(key, entry);
    while (sessionCache.size > MAX_CACHED_SESSIONS) {
        const oldest = sessionCache.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        const dropped = sessionCache.get(oldest);
        if (dropped !== undefined) clearRetryTimer(dropped);
        sessionCache.delete(oldest);
    }
    return entry;
}

function resetEntry(key) {
    const existing = sessionCache.get(key);
    if (existing !== undefined) {
        clearRetryTimer(existing);
        existing.generation += 1;
        existing.lastPositive = null;
        existing.verified = null;
        existing.latestKey = null;
        existing.inFlightKey = null;
        existing.pending = null;
        existing.retryKey = null;
        existing.retryAttempts = 0;
    }
}

async function scanLastNonZeroStep(env, s) {
    const boundaryId = typeof s.usageMessageId === "string" && s.usageMessageId !== "" ? s.usageMessageId : null;
    const serverOpt = typeof s.serverId === "string" && s.serverId !== "" ? { server: s.serverId, timeout: 8 } : { timeout: 8 };
    const sid = env.Server.EncodeUri(s.id);
    let reached = boundaryId === null;
    let cursor = null;

    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
        const path =
            cursor === null
                ? `/api/session/${sid}/message?order=desc&limit=${SCAN_PAGE_LIMIT}`
                : `/api/session/${sid}/message?limit=${SCAN_PAGE_LIMIT}&cursor=${env.Server.EncodeUri(cursor)}`;
        let res;
        try {
            res = await env.Server.RequestAsync("GET", path, null, serverOpt);
        } catch (_e) {
            return { kind: "error" };
        }
        if (!res || !res.ok || !res.json || !Array.isArray(res.json.data)) {
            return { kind: "error" };
        }
        const items = res.json.data;
        for (let i = 0; i < items.length; i += 1) {
            const m = items[i];
            if (!m || typeof m !== "object") continue;
            if (!reached) {
                if (m.id === boundaryId) {
                    reached = true;
                } else {
                    continue;
                }
            }
            if (m.type === "compaction" && m.status === "completed") {
                return { kind: "compacted", total: null, providerId: null, modelId: null };
            }
            if (m.type === "assistant" && m.tokens != null) {
                const total = messageTokenTotal(m.tokens);
                if (total > 0) {
                    const model = m.model && typeof m.model === "object" ? m.model : null;
                    return {
                        kind: "measured",
                        total,
                        providerId: model && typeof model.providerID === "string" ? model.providerID : null,
                        modelId: model && typeof model.id === "string" ? model.id : null,
                    };
                }
            }
        }
        const next =
            res.json.cursor && typeof res.json.cursor.next === "string" && res.json.cursor.next !== ""
                ? res.json.cursor.next
                : null;
        if (next === null || items.length === 0) {
            if (!reached) {
                return { kind: "incomplete" };
            }
            return { kind: "empty", total: 0, providerId: null, modelId: null };
        }
        cursor = next;
    }

    // Exhausted the page budget before reaching the start of history or locating the boundary.
    return { kind: "incomplete" };
}

function scheduleRetry(env, s, entry, scanKey, startGen) {
    clearRetryTimer(entry);
    if (entry.retryKey !== scanKey) {
        entry.retryKey = scanKey;
        entry.retryAttempts = 0;
    }
    if (entry.retryAttempts >= MAX_RETRY_ATTEMPTS) {
        return;
    }
    const delayMs = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, entry.retryAttempts));
    entry.retryAttempts += 1;
    entry.retryTimer = setTimeout(() => {
        entry.retryTimer = null;
        if (entry.generation !== startGen || entry.latestKey !== scanKey || entry.inFlightKey !== null) {
            return;
        }
        launchScan(env, s, entry, scanKey);
    }, delayMs);
}

function launchScan(env, s, entry, scanKey) {
    const startGen = entry.generation;
    entry.inFlightKey = scanKey;
    task.spawn(async () => {
        const result = await scanLastNonZeroStep(env, s);
        if (entry.generation !== startGen) {
            return;
        }
        entry.inFlightKey = null;

        // If a newer zero-step boundary arrived while this scan was in flight, discard this stale
        // result so it can never overwrite the held display with a pre-revert or pre-compaction count.
        if (entry.latestKey !== scanKey) {
            const queued = entry.pending;
            entry.pending = null;
            if (queued !== null && entry.generation === startGen && queued.scanKey === entry.latestKey) {
                launchScan(queued.env, queued.session, entry, queued.scanKey);
            }
            return;
        }

        if (result.kind === "error") {
            scheduleRetry(env, s, entry, scanKey, startGen);
        } else if (result.kind === "measured") {
            clearRetryTimer(entry);
            entry.retryKey = null;
            entry.retryAttempts = 0;
            entry.verified = { key: scanKey, kind: "measured", total: result.total, providerId: result.providerId, modelId: result.modelId };
            entry.lastPositive = { total: result.total, providerId: result.providerId, modelId: result.modelId };
        } else if (result.kind === "incomplete") {
            clearRetryTimer(entry);
            entry.retryKey = null;
            entry.retryAttempts = 0;
            // Incomplete scan: never commit 0 as confirmed empty and never discard a known positive reading.
            entry.verified = { key: scanKey, kind: "incomplete" };
        } else {
            // Confirmed `compacted` or `empty` (reached start of history).
            clearRetryTimer(entry);
            entry.retryKey = null;
            entry.retryAttempts = 0;
            entry.verified = { key: scanKey, kind: result.kind, total: result.total, providerId: null, modelId: null };
            entry.lastPositive = null;
        }
        env.refresh();
    });
}

function scheduleZeroStepScan(env, s, entry, scanKey) {
    if (entry.latestKey !== scanKey) {
        entry.latestKey = scanKey;
        clearRetryTimer(entry);
        entry.retryKey = null;
        entry.retryAttempts = 0;
    }
    if (entry.inFlightKey === scanKey) return;
    if (entry.inFlightKey !== null) {
        entry.pending = { env, session: s, scanKey };
        return;
    }
    if (entry.retryKey === scanKey && (entry.retryTimer !== null || entry.retryAttempts >= MAX_RETRY_ATTEMPTS)) {
        return;
    }
    launchScan(env, s, entry, scanKey);
}

function resolveUsage(env, s, unmeasured) {
    const key = cacheKey(s);
    const u = s.usage;
    if (!u) {
        resetEntry(key);
        return { total: unmeasured ? null : 0, providerId: null, modelId: null };
    }
    const raw = rawSessionUsageTotal(u);
    const entry = getEntry(key);
    if (raw > 0) {
        clearRetryTimer(entry);
        entry.generation += 1;
        entry.lastPositive = {
            total: raw,
            providerId: s.usageProviderId || null,
            modelId: s.usageModelId || null,
        };
        entry.verified = null;
        entry.latestKey = null;
        entry.inFlightKey = null;
        entry.pending = null;
        entry.retryKey = null;
        entry.retryAttempts = 0;
        return { total: raw, providerId: entry.lastPositive.providerId, modelId: entry.lastPositive.modelId };
    }

    // All-zero assistant step: deduplicate by `(serverId, sessionId, usageMessageId)` so unrelated
    // `messagesVersion` ticks (inbox updates, completion timestamps) do not re-fetch history.
    const scanKey = usageScanKey(s);
    if (entry.verified !== null && entry.verified.key === scanKey) {
        if (entry.verified.kind === "measured") {
            return { total: entry.verified.total, providerId: entry.verified.providerId, modelId: entry.verified.modelId };
        }
        if (entry.verified.kind === "empty") {
            return { total: 0, providerId: null, modelId: null };
        }
        if (entry.verified.kind === "incomplete" && entry.lastPositive !== null) {
            return { total: entry.lastPositive.total, providerId: entry.lastPositive.providerId, modelId: entry.lastPositive.modelId };
        }
        // `compacted` or `incomplete` without a cached reading: show unmeasured (`—`).
        return { total: null, providerId: null, modelId: null };
    }

    scheduleZeroStepScan(env, s, entry, scanKey);
    if (entry.lastPositive !== null) {
        return { total: entry.lastPositive.total, providerId: entry.lastPositive.providerId, modelId: entry.lastPositive.modelId };
    }
    // Cold open awaiting the first server answer: show `—` rather than a false `0`.
    return { total: null, providerId: null, modelId: null };
}

function usageStats(env, s, unmeasured) {
    const resolved = resolveUsage(env, s, unmeasured);
    const total = resolved.total;
    const usageProviderId = resolved.providerId || s.usageProviderId || null;
    const usageModelId = resolved.modelId || s.usageModelId || null;
    let percent = null;
    let modelInfo = null;
    if (total != null && total > 0 && usageProviderId && usageModelId) {
        modelInfo = env.Models.Get(usageProviderId, usageModelId);
        const limit = modelInfo ? modelInfo.contextLimit : null;
        if (limit != null && limit > 0) {
            percent = Math.max(0, Math.min(100, Math.round((total / limit) * 100)));
        }
    } else if (total === 0 && s.usage && usageProviderId && usageModelId) {
        modelInfo = env.Models.Get(usageProviderId, usageModelId);
        const limit = modelInfo ? modelInfo.contextLimit : null;
        if (limit != null && limit > 0) {
            percent = 0;
        }
    }
    return { total, percent, modelInfo, usageProviderId, usageModelId };
}

indicator.usage = function (env, s, unmeasured) {
    const stats = usageStats(env, s, unmeasured);
    // Spend anywhere in the family shows the cost, even on a free model; an unknown model too,
    // except OpenCode Go at zero spend (`indicator.tsx`).
    let provider = s.providerId;
    let model = s.modelId;
    if (model == null || model === "") {
        provider = stats.usageProviderId;
        model = stats.usageModelId;
    }
    let showCost = s.cost > 0;
    if (!showCost) {
        if (provider === "opencode-go") {
            showCost = false;
        } else if (model == null || model === "") {
            showCost = true;
        } else {
            const resolvedProvider = provider || "";
            const info =
                stats.modelInfo !== null && resolvedProvider === stats.usageProviderId && model === stats.usageModelId
                    ? stats.modelInfo
                    : env.Models.Get(resolvedProvider, model);
            showCost = !info || info.modelName == null || info.paid === true;
        }
    }
    return { total: stats.total, percent: stats.percent, cost: s.cost, showCost };
};

// The Context tab label's ring at `percent`: Desktop's ProgressCircle in its indicator look.
function ring(percent) {
    return ui.progressCircle({
        appearance: "indicator",
        size: 16,
        strokeWidth: 2,
        percentage: percent,
        overlay: "surface-press",
    });
}

// The session header's compact 16 px ring (`shell/view/header/plugins/context.rs`).
function headerRing(percent) {
    return ui.progressCircle({
        appearance: "compact",
        size: 16,
        strokeWidth: 1.5,
        percentage: percent,
    });
}

function themeKey(env) {
    const theme = env.Theme.Current();
    return `${theme.id}:${theme.scheme}`;
}

// The session header trigger (`shell/view/header/plugins/context.rs`): compact ring + compact
// token count + optional cost in wide mode (toggles the Context side tab); ring-only popover
// trigger in compact mode.
indicator.header = function (env, view, props) {
    const sid = props && props.sessionId ? props.sessionId : "";
    if (sid === "") return null;
    const session = env.Sessions.Get(sid);
    if (session == null) return null;

    const compact = props.compact === true;
    const usage = indicator.usage(env, session, false);
    const open = compact ? env.Popover.IsOpen("usage") : env.Layout.PanelState("main", sid) === "visible";
    const localeId = env.I18n.Locale().id;
    const theme = themeKey(env);
    const dark = view.dark === true;
    const totalKey = usage.total == null ? "unmeasured" : String(usage.total);
    const pctKey = usage.percent == null ? "none" : String(usage.percent);
    const memoVer = `${sid}:${compact ? 1 : 0}:${open ? 1 : 0}:${totalKey}:${pctKey}:${usage.cost}:${usage.showCost ? 1 : 0}:${theme}:${dark ? 1 : 0}:${localeId}`;

    return view.Memo("session-header-context", memoVer, () => {
        const percent = usage.percent != null ? usage.percent : 0;
        const circle = headerRing(percent);
        const btnKey = "context-usage";
        const label = env.I18n.T(compact ? "usage.view" : "usage.toggle");
        const tokensText =
            usage.total != null ? env.I18n.Number(usage.total, { notation: "compact" }) : "\u2014";
        const costText = usage.showCost ? env.I18n.Number(usage.cost, { style: "currency" }) : "";

        let spoken = label;
        if (usage.total != null) {
            spoken += `, ${tokensText}`;
            if (usage.percent != null) {
                spoken += `, ${usage.percent}%`;
            }
        }
        if (usage.showCost && costText !== "") {
            spoken += `, ${costText}`;
        }

        if (compact) {
            return ui.row(
                {
                    key: btnKey,
                    role: "button",
                    h: 28,
                    px: 6,
                    gap: 8,
                    align: "center",
                    radius: 6,
                    fill: open ? "surface-press" : undefined,
                    hover: "surface-hover",
                    press: "surface-press",
                    label: spoken,
                    help: label,
                    onPress: view.Handler(() => {
                        if (env.Popover.IsOpen("usage")) {
                            env.Popover.Close();
                        } else {
                            env.Popover.Open("usage", { anchorKey: btnKey, side: "bottom", align: "end", gap: 4 });
                        }
                    }),
                },
                [circle]
            );
        }

        // Light-mode `text-faint` drops contrast on white; match native `context.rs:231`.
        /** @type {SemanticToken} */
        const digitColor = dark ? "text-faint" : "text-muted";
        /** @type {UiTextProps} */
        const metricFont = {
            size: 13,
            weight: 440,
            lineHeight: 20,
            tracking: -0.04,
            tabular: true,
            noWrap: true,
            color: digitColor,
        };
        const children = [circle, ui.text(tokensText, metricFont)];
        if (usage.showCost) {
            children.push(
                ui.box({ w: 6, center: true }, [
                    ui.text("\u00b7", { size: 13, weight: 440, lineHeight: 20, tracking: -0.04, color: "text-faint" }),
                ]),
                ui.text(costText, metricFont)
            );
        }
        return ui.row(
            {
                key: btnKey,
                role: "button",
                h: 28,
                px: 6,
                gap: 8,
                align: "center",
                radius: 6,
                hover: "surface-hover",
                press: "surface-press",
                label: spoken,
                help: label,
                onPress: view.Handler(() => {
                    env.Layout.TogglePanel("main", { sessionId: sid });
                }),
            },
            children
        );
    });
};

// The narrow header's usage menu: tokens, cost, context share, then View context usage.
indicator.menu = function (env, view, props) {
    const session = env.Sessions.Routed();
    if (session == null) {
        return null;
    }
    const unmeasured = props != null && props.data != null && props.data.unmeasured === true;
    const usage = indicator.usage(env, session, unmeasured);
    /** @type {{ size: number, weight: FontWeight, lineHeight: number, tracking: number }} */
    const font = { size: 13, weight: "regular", lineHeight: 16, tracking: -0.04 };
    function line(name, value) {
        return ui.row({ w: "full", h: 28, px: 12, gap: 16, align: "center", justify: "between" }, [
            ui.text(name, {
                size: font.size,
                weight: font.weight,
                lineHeight: font.lineHeight,
                tracking: font.tracking,
                color: "text-muted",
                truncate: true,
                shrink: true,
                minW: 0,
            }),
            ui.text(value, {
                size: font.size,
                weight: font.weight,
                lineHeight: font.lineHeight,
                tracking: font.tracking,
                tabular: true,
                noWrap: true,
                shrink: false,
                color: "text-chrome",
            }),
        ]);
    }
    const rows = [line(env.I18n.T("usage.tokens"), usage.total != null ? env.I18n.Number(usage.total) : "\u2014")];
    if (usage.showCost) {
        rows.push(line(env.I18n.T("usage.cost"), env.I18n.Number(usage.cost, { style: "currency" })));
    }
    rows.push(line(env.I18n.T("usage.usage"), usage.total != null ? `${usage.percent ?? 0}%` : "\u2014"));
    rows.push(ui.box({ w: "full", py: 2 }, [ui.box({ w: "full", h: 1, fill: "border-weak" })]));
    rows.push(
        ui.row(
            {
                key: "context-usage-view",
                role: "button",
                h: 28,
                pl: 12,
                pr: 6,
                align: "center",
                radius: 4,
                hover: "surface-hover",
                hoverTransition: "instant",
                onPress: () => {
                    env.Popover.Close();
                    env.Layout.OpenPanel("main");
                },
            },
            [
                ui.text(env.I18n.T("usage.view"), {
                    size: font.size,
                    weight: font.weight,
                    lineHeight: font.lineHeight,
                    tracking: font.tracking,
                    color: "text-chrome",
                }),
            ]
        )
    );
    return ui.col(
        {
            key: "context-usage-menu",
            role: "list",
            label: env.I18n.T("usage.view"),
            w: 200,
            pad: 2,
            radius: 6,
            fill: "surface-1",
            shadow: "floating",
        },
        rows
    );
};

// The Context tab's label: the ring in its indicator look, 8 from the title, which keeps the
// trigger's muted ink (`packages/gui-plugins/src/context/renderer.tsx:22-26`; `truncate` +
// `minW = 0` so the title shortens with an ellipsis in a narrow tab rather than overlapping
// the close button).
indicator.label = function (env, view, props) {
    const session = props.sessionId ? env.Sessions.Get(props.sessionId) : null;
    const percent = session ? (usageStats(env, session, false).percent ?? 0) : 0;
    const localeId = env.I18n.Locale().id;
    return view.Memo("tab-label", `${percent}:${themeKey(env)}:${localeId}`, () => {
        return ui.row({ shrink: true, minW: 0, gap: 8, align: "center" }, [
            ring(percent),
            ui.text(env.I18n.T("tab.title"), {
                size: 13,
                weight: "regular",
                lineHeight: 16,
                tracking: -0.04,
                tabular: true,
                color: "text-muted",
                truncate: true,
                shrink: true,
                minW: 0,
            }),
        ]);
    });
};

indicator.resetScanCache = function () {
    for (const entry of sessionCache.values()) {
        clearRetryTimer(entry);
        entry.verified = null;
        entry.retryKey = null;
        entry.retryAttempts = 0;
    }
};

indicator.clearCache = function () {
    for (const entry of sessionCache.values()) {
        clearRetryTimer(entry);
    }
    sessionCache.clear();
};

module.exports = indicator;
