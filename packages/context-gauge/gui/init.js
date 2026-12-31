// Local override for the built-in Context plugin (OpenCode 2.6.7).
// Replaces Desktop's native Rust `session.header` context ring (suppressed automatically for
// `Tier::Override`) with a JS header slot at the same order (10) while keeping the compact usage
// popover, raw context dialog, and unified Context tab. The header gauge, popover, and tab ring
// skip all-zero assistant steps instead of flashing 0 during multi-step turns (such as Gemini lead
// follow-on tool calls).

const plugin = require("@opencode/plugin");
const indicator = require("./indicator");

let _tab = null;
function loadTab() {
    return _tab || (_tab = require("./tab.js"));
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    // Plugin-scoped redraw signal: avoids Contribution.Refresh()'s global plugin_host::EPOCH bump,
    // which otherwise invalidates every unrelated plugin surface and shell region on each hover.
    const changed = ctx.CreateSignal();
    let pendingHot = null;

    const env = {
        Sessions: ctx.GetService("Sessions"),
        Models: ctx.GetService("Models"),
        Server,
        Images: ctx.GetService("Images"),
        I18n,
        Theme: ctx.GetService("Theme"),
        Toast: ctx.GetService("Toast"),
        Commands: ctx.GetService("Commands"),
        Layout: ctx.GetService("Layout"),
        Popover: ctx.GetService("Popover"),
        Dialog: ctx.GetService("Dialog"),
        System: ctx.GetService("System"),
        state: null,
        refresh: () => {
            changed.Fire();
        },
        version: () => changed.Version(),
    };

    function applyHot(target, saved) {
        if (typeof saved.selectedCat === "string") target.selectedCat = saved.selectedCat;
        if (saved.timeMode === "added" || saved.timeMode === "total" || saved.timeMode === "cache") {
            target.timeMode = saved.timeMode;
        }
    }

    function ensureTab() {
        const mod = loadTab();
        if (env.state === null) {
            env.state = mod.newState();
            if (pendingHot !== null) {
                applyHot(env.state, pendingHot);
                pendingHot = null;
            }
        }
        return mod;
    }

    ctx.BindHotState(
        () => {
            if (env.state !== null) {
                return { selectedCat: env.state.selectedCat, timeMode: env.state.timeMode };
            }
            return {
                selectedCat: pendingHot && typeof pendingHot.selectedCat === "string" ? pendingHot.selectedCat : null,
                timeMode:
                    pendingHot &&
                    (pendingHot.timeMode === "added" || pendingHot.timeMode === "total" || pendingHot.timeMode === "cache")
                        ? pendingHot.timeMode
                        : "added",
            };
        },
        (saved) => {
            if (saved && typeof saved === "object") {
                if (env.state !== null) {
                    applyHot(env.state, saved);
                } else {
                    pendingHot = saved;
                }
            }
        }
    );

    let headerReg = null;
    let popoverReg = null;
    let dialogReg = null;
    let panelReg = null;

    function register() {
        if (headerReg != null) headerReg.Withdraw();
        if (popoverReg != null) popoverReg.Withdraw();
        if (dialogReg != null) dialogReg.Withdraw();
        if (panelReg != null) panelReg.Withdraw();

        headerReg = ctx.AddSlot({
            id: "header",
            at: "session.header",
            order: 10,
            render: (view, props) => indicator.header(env, view, props),
        });

        popoverReg = ctx.AddPopover({
            id: "usage",
            title: I18n.T("usage.view"),
            render: (view, props) => indicator.menu(env, view, props),
        });

        dialogReg = ctx.AddDialog({
            id: "raw",
            title: I18n.T("rawModal.title"),
            size: "x-large",
            render: (view) => ensureTab().rawDialog(env, view),
            onDismiss: () => {
                if (_tab !== null && env.state !== null) {
                    _tab.closeRawModal(env);
                }
            },
        });

        panelReg = ctx.AddPanel({
            id: "main",
            title: I18n.T("tab.title"),
            description: I18n.T("usage.view"),
            icon: "status",
            launcher: false,
            first: true,
            fallback: true,
            mobile: { title: I18n.T("tab.title"), order: 40, kind: "menu", icon: "status" },
            render: (view, props) => ensureTab().panel(env, view, props),
            label: (view, props) => indicator.label(env, view, props),
        });
    }

    register();
    I18n.Changed.Connect(() => {
        register();
    });
    Server.Connected.Connect((up) => {
        if (up) {
            indicator.resetScanCache();
            changed.Fire();
        }
    });
    if (ctx.Disposing) {
        ctx.Disposing.Connect(() => {
            indicator.clearCache();
        });
    }
});
