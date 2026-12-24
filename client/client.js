/**
 * dsh-antigravity-native client half: the Settings -> Models card that curates
 * which Antigravity models the picker offers. One checkbox per model agy
 * reports, plus Save and "Every model" to clear the allowlist.
 *
 * What it writes is `models` in the `antigravity-native` namespace: unset or
 * empty means every model; a non-empty list is an exact allowlist (see
 * lib/catalog.js). Discovery goes through llm.discoverModels, which reports
 * every candidate, so a disabled model stays on the list and can be enabled.
 */
window.__ModuleLoader__.load({
	id: "@archiethemonger/dsh-antigravity-native",
	factory: (require) => {
		var module = { exports: {} };

		const MODELS_KEY = "antigravity-native";
		const USAGE_ROUTE = "/antigravity-usage.json";
		const USAGE_DOCK_ID = "antigravity-usage";
		const USAGE_POLL_MS = 30000;

		function mountUsageMeter(require) {
			const React = require("react");
			const ReactDOM = require("react-dom");
			const h = React.createElement;
			const { useState, useEffect, useRef } = React;

			const RING_R = 5.5;
			const RING_C = 2 * Math.PI * RING_R;

			function clampPct(v) {
				const n = typeof v === "number" ? v : Number(v);
				if (!Number.isFinite(n)) return 0;
				return Math.min(100, Math.max(0, n));
			}

			function toneColor(pct) {
				if (pct >= 90) return "var(--dsw-alias-state-error-primary, #d94646)";
				if (pct >= 70) return "var(--dsw-alias-state-warn-primary, #d99b26)";
				return "var(--dsw-alias-state-success-primary, #2e9e68)";
			}

			function fmtRemaining(ms) {
				if (!Number.isFinite(ms) || ms <= 0) return "soon";
				const mins = Math.max(1, Math.round(ms / 60000));
				if (mins < 60) return `${mins}m`;
				const hrs = Math.floor(mins / 60);
				const rm = mins % 60;
				if (hrs < 24) return rm > 0 ? `${hrs}h ${rm}m` : `${hrs}h`;
				const days = Math.floor(hrs / 24);
				const rh = hrs % 24;
				return rh > 0 ? `${days}d ${rh}h` : `${days}d`;
			}

			function activeProvider(selection) {
				return (selection?.next ?? selection?.lastUsed ?? null)?.provider ?? null;
			}

			function Ring({ percent }) {
				const pct = clampPct(percent);
				const filled = (RING_C * pct) / 100;
				return h(
					"svg",
					{ width: 14, height: 14, viewBox: "0 0 14 14", "aria-hidden": true, style: { flexShrink: 0 } },
					h("circle", { cx: 7, cy: 7, r: RING_R, fill: "none", stroke: "var(--dsw-alias-border-l4, rgba(128,128,128,0.28))", strokeWidth: 2 }),
					h("circle", {
						cx: 7,
						cy: 7,
						r: RING_R,
						fill: "none",
						stroke: toneColor(pct),
						strokeWidth: 2,
						strokeDasharray: `${filled} ${RING_C}`,
						strokeLinecap: "round",
						transform: "rotate(-90 7 7)",
					}),
				);
			}

			function AntigravityUsageMeter(props) {
				const modelSelection = typeof props?.useProjection === "function" ? props.useProjection("modelSelection") : props?.modelSelection;
				if (activeProvider(modelSelection) !== MODELS_KEY) return null;
				return h(AntigravityUsagePill);
			}

			function AntigravityUsagePill() {
				const [state, setState] = useState({ snapshot: null, now: Date.now(), loading: false });
				const [open, setOpen] = useState(false);
				const [pos, setPos] = useState({ left: 16, bottom: 60 });
				const triggerRef = useRef(null);
				const panelRef = useRef(null);

				const load = async (force = false) => {
					setState((prev) => ({ ...prev, loading: true }));
					try {
						const url = force ? `${USAGE_ROUTE}?refresh=1` : USAGE_ROUTE;
						const res = await fetch(url, { cache: "no-store" });
						if (!res.ok) throw new Error(`HTTP ${res.status}`);
						const data = await res.json();
						setState({ snapshot: data?.snapshot ?? null, now: Number(data?.now) || Date.now(), loading: false });
					} catch (error) {
						setState({
							snapshot: { ok: false, code: "host_unreachable", message: String(error?.message ?? error) },
							now: Date.now(),
							loading: false,
						});
					}
				};

				useEffect(() => {
					void load(false);
					const id = setInterval(() => {
						if (document.visibilityState === "visible") void load(false);
					}, USAGE_POLL_MS);
					return () => clearInterval(id);
				}, []);

				useEffect(() => {
					if (!open) return undefined;
					const onDown = (event) => {
						if (panelRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
						setOpen(false);
					};
					const onKey = (event) => {
						if (event.key === "Escape") setOpen(false);
					};
					document.addEventListener("mousedown", onDown);
					document.addEventListener("keydown", onKey);
					return () => {
						document.removeEventListener("mousedown", onDown);
						document.removeEventListener("keydown", onKey);
					};
				}, [open]);

				const snap = state.snapshot;
				const five = snap?.ok === true ? snap.windows?.fiveHour : undefined;
				const week = snap?.ok === true ? snap.windows?.weekly : undefined;
				const toggle = () => {
					if (!open && triggerRef.current) {
						const rect = triggerRef.current.getBoundingClientRect();
						const left = Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - 312));
						setPos({ left, bottom: Math.max(12, window.innerHeight - rect.top + 8) });
					}
					setOpen((v) => !v);
				};

				const pillStyle = {
					display: "inline-flex",
					alignItems: "center",
					gap: 6,
					height: 24,
					padding: "0 8px",
					borderRadius: 999,
					border: "0.5px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.28))",
					background: "var(--dsw-alias-bg-layer-2, transparent)",
					color: "var(--dsw-alias-label-secondary)",
					fontSize: 11,
					lineHeight: "16px",
					cursor: "pointer",
					whiteSpace: "nowrap",
				};

				const renderItem = (label, win) => {
					if (!win) return null;
					const pct = Math.round(clampPct(win.percent));
					return h(
						"span",
						{ style: { display: "inline-flex", alignItems: "center", gap: 4 } },
						h(Ring, { percent: pct }),
						h("span", null, `${label} ${pct}%`),
					);
				};

				const dialog = open && typeof document !== "undefined"
					? ReactDOM.createPortal(
							h(
								"div",
								{
									ref: panelRef,
									role: "dialog",
									"aria-label": "Antigravity usage",
									style: {
										position: "fixed",
										left: pos.left,
										bottom: pos.bottom,
										width: 300,
										zIndex: 1000,
										padding: 12,
										borderRadius: 12,
										border: "0.5px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.3))",
										background: "var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-1, #fff))",
										boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
										display: "flex",
										flexDirection: "column",
										gap: 10,
										fontSize: 12,
										color: "var(--dsw-alias-label-primary)",
									},
								},
								h(
									"div",
									{ style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } },
									h("strong", { style: { fontSize: 13 } }, "Antigravity usage"),
									h(
										"button",
										{
											type: "button",
											onClick: () => void load(true),
											disabled: state.loading,
											style: {
												height: 24,
												padding: "0 8px",
												borderRadius: 6,
												border: "0.5px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.3))",
												background: "transparent",
												color: "var(--dsw-alias-label-primary)",
												fontSize: 11,
												cursor: "pointer",
											},
										},
										state.loading ? "Refreshing…" : "Refresh",
									),
								),
								snap?.ok === true && Array.isArray(snap.groups)
									? snap.groups.map((group) =>
											h(
												"div",
												{ key: group.name, style: { display: "flex", flexDirection: "column", gap: 6 } },
												h("span", { style: { fontSize: 11, fontWeight: 600, color: "var(--dsw-alias-label-secondary)" } }, group.name),
												group.buckets.map((bucket) => {
													const pct = clampPct(bucket.percent);
													const resetMs = bucket.resetsAt ? Date.parse(bucket.resetsAt) - state.now : NaN;
													const label = bucket.window === "5h" ? "5-hour" : bucket.window === "weekly" ? "Weekly" : bucket.name || bucket.id;
													return h(
														"div",
														{ key: bucket.id || label, style: { display: "flex", flexDirection: "column", gap: 3 } },
														h(
															"div",
															{ style: { display: "flex", justifyContent: "space-between", gap: 8 } },
															h("span", null, label),
															h("span", { style: { fontVariantNumeric: "tabular-nums" } }, `${Math.round(pct)}% used`),
														),
														h(
															"div",
															{ style: { height: 5, borderRadius: 999, background: "var(--dsw-alias-border-l4, rgba(128,128,128,0.22))", overflow: "hidden" } },
															h("div", { style: { width: `${pct}%`, height: "100%", borderRadius: 999, background: toneColor(pct) } }),
														),
														bucket.resetsAt
															? h("span", { style: { fontSize: 10, color: "var(--dsw-alias-label-tertiary)" } }, `Resets in ${fmtRemaining(resetMs)}`)
															: null,
													);
												}),
											),
										)
									: h("span", { style: { color: "var(--dsw-alias-label-tertiary)" } }, snap?.message || "Waiting for usage reading…"),
							),
							document.body,
						)
					: null;

				return h(
					React.Fragment,
					null,
					h(
						"button",
						{
							ref: triggerRef,
							type: "button",
							onClick: toggle,
							style: pillStyle,
							"aria-label": five || week
								? `Antigravity usage${five ? ` 5h ${Math.round(five.percent)}%` : ""}${week ? ` weekly ${Math.round(week.percent)}%` : ""}`
								: "Antigravity usage",
						},
						h("span", { style: { fontWeight: 600 } }, "AGY"),
						five ? renderItem("5h", five) : null,
						week ? renderItem("Wk", week) : null,
						!five && !week ? h("span", null, state.loading ? "…" : "unavailable") : null,
					),
					dialog,
				);
			}

			return AntigravityUsageMeter;
		}

		function mountModelsCard(require, ctx) {
			const React = require("react");
			const h = React.createElement;
			const { useState, useEffect, useRef } = React;
			const useSafeLayoutEffect = typeof React.useLayoutEffect === "function" ? React.useLayoutEffect : useEffect;

			const titleStyle = { margin: 0, fontSize: 13, fontWeight: 500, color: "var(--dsw-alias-label-primary)" };
			const noteStyle = { margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-label-tertiary)" };
			const errorStyle = { ...noteStyle, color: "var(--dsw-alias-state-error-primary)" };
			const listStyle = { listStyle: "none", margin: "4px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 6 };
			const rowStyle = { display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--dsw-alias-label-primary)" };
			const idStyle = { fontFamily: "var(--dsh-font-mono, monospace)", fontSize: 11, color: "var(--dsw-alias-label-tertiary)" };
			const buttonStyle = {
				alignSelf: "flex-start",
				height: 30,
				padding: "0 12px",
				font: "inherit",
				fontSize: 13,
				color: "var(--dsw-alias-label-primary)",
				background: "var(--dsw-alias-interactive-bg-hover)",
				border: ".5px solid var(--dsw-alias-border-l4)",
				borderRadius: "var(--dsw-radius-md)",
				cursor: "pointer",
			};

			let cached;
			const formScope = (ns) => {
				if (cached !== undefined && cached.ns === ns) return cached.scope;
				const configForms = ctx.configForms;
				if (typeof configForms?.get !== "function") return null;
				cached = { ns, scope: configForms.get(ns) };
				return cached.scope;
			};

			function useForm(scope) {
				const [snapshot, setSnapshot] = useState(() => scope?.getSnapshot());
				useEffect(() => {
					if (!scope) {
						setSnapshot(undefined);
						return undefined;
					}
					setSnapshot(scope.getSnapshot());
					return scope.subscribe(() => setSnapshot(scope.getSnapshot()));
				}, [scope]);
				return snapshot;
			}

			function useCatalog(ns, route, nonce) {
				const [state, setState] = useState({ status: "loading", models: [], error: "" });
				useEffect(() => {
					const llm = ctx.remote?.llm;
					if (typeof llm?.discoverModels !== "function") {
						setState({ status: "error", models: [], error: "this client exposes no model directory" });
						return undefined;
					}
					let alive = true;
					setState({ status: "loading", models: [], error: "" });
					llm.discoverModels(ns, { provider: route }).then(
						(response) => {
							if (!alive) return;
							if (response?.ok !== true) {
								setState({ status: "error", models: [], error: String(response?.error?.message ?? "the host refused the model list") });
								return;
							}
							setState({ status: "ready", models: Array.isArray(response.value) ? response.value : [], error: "" });
						},
						(error) => {
							if (alive) setState({ status: "error", models: [], error: String(error?.message ?? error) });
						},
					);
					return () => {
						alive = false;
					};
				}, [ns, route, nonce]);
				return state;
			}

			// The saved allowlist, or null when the list is unset/empty (every model).
			function readSaved(snapshot) {
				const value = snapshot?.value?.models;
				const ids = (Array.isArray(value) ? value : [])
					.map((entry) => (typeof entry === "string" ? entry : entry?.id))
					.filter((id) => typeof id === "string" && id.length > 0);
				return ids.length > 0 ? ids : null;
			}

			function candidateRows(models, saved) {
				const rows = models.map((model) => ({ id: model.id, name: typeof model.name === "string" && model.name ? model.name : model.id }));
				const known = new Set(rows.map((row) => row.id));
				for (const id of saved ?? []) if (!known.has(id)) rows.push({ id, name: id });
				return rows;
			}

			function sameIds(left, right) {
				const a = new Set(left);
				const b = new Set(right);
				if (a.size !== b.size) return false;
				for (const id of a) if (!b.has(id)) return false;
				return true;
			}

			function AntigravityModelsCard(props) {
				// The host renders this slot inside collapsed saved rows too, before
				// the row's Edit button is pressed. Only the open/setup/add postures
				// show the card; observe the host row class so expanding it reveals
				// the details without remounting the registration.
				const cardRef = useRef(null);
				const [revealed, setRevealed] = useState(false);
				useSafeLayoutEffect(() => {
					const node = cardRef.current;
					if (!node || typeof node.closest !== "function") {
						setRevealed(true);
						return undefined;
					}
					const row = node.closest("li");
					if (!row) {
						setRevealed(true);
						return undefined;
					}
					const update = () => {
						const classes = String(row.className || "").split(/\s+/);
						const savedRow = classes.some((name) => name.endsWith("rowCard"));
						const openRow = classes.some((name) => name.endsWith("rowCardOpen"));
						setRevealed(!savedRow || openRow);
					};
					update();
					if (typeof MutationObserver !== "function") return undefined;
					const observer = new MutationObserver(update);
					observer.observe(row, { attributes: true, attributeFilter: ["class"] });
					return () => observer.disconnect();
				}, []);

				return h(
					React.Fragment,
					null,
					h("span", { ref: cardRef, hidden: true, style: { display: "none" } }),
					revealed ? h(AntigravityModelsEditor, props) : null,
				);
			}

			function AntigravityModelsEditor(props) {
				const route = props.provider?.provider ?? "antigravity-native";
				const ns = props.provider?.settingsNs ?? MODELS_KEY;
				const scope = formScope(ns);
				const snapshot = useForm(scope);
				const [nonce, setNonce] = useState(0);
				const catalog = useCatalog(ns, route, nonce);
				const [draft, setDraft] = useState(null);
				const [busy, setBusy] = useState(false);
				const [message, setMessage] = useState("");
				const [failure, setFailure] = useState("");

				const saved = readSaved(snapshot);
				const rows = candidateRows(catalog.models, saved);
				const enabled = new Set(draft ?? saved ?? catalog.models.map((model) => model.id));
				const writable = snapshot?.status === "ready" && snapshot?.writable === true;
				const dirty = draft !== null && !sameIds(draft, saved ?? catalog.models.map((model) => model.id));

				const toggle = (id) => {
					setMessage("");
					setFailure("");
					setDraft(() => {
						const next = new Set(enabled);
						if (next.has(id)) next.delete(id);
						else next.add(id);
						return next;
					});
				};

				// scope.mutate() answers false when the host refused the write (conflict,
				// or the field is no longer volatile); the form has reloaded itself, so the
				// draft must not be reported as saved.
				const persist = async (ops, done) => {
					if (!scope || !writable || busy) return;
					setBusy(true);
					setFailure("");
					setMessage("");
					try {
						const written = await scope.mutate(ops, snapshot.revision);
						if (!written) {
							setFailure("The host refused the save and reloaded the form. Check the list and try again.");
							return;
						}
						setDraft(null);
						setMessage(done);
					} catch (error) {
						setFailure(String(error?.message ?? error));
					} finally {
						setBusy(false);
					}
				};

				const save = () => {
					const ordered = rows.map((row) => row.id).filter((id) => enabled.has(id));
					if (ordered.length === 0) {
						setFailure("Keep at least one model checked, or use “Every model” to drop the list.");
						return;
					}
					return persist([{ op: "set", path: ["models"], value: ordered }], "Saved. The picker offers exactly these models.");
				};

				const resetAll = () => persist([{ op: "unset", path: ["models"] }], "Every model Antigravity reports is offered again.");

				return h(
					"div",
					{ style: { display: "flex", flexDirection: "column", gap: 8, padding: "2px 0" } },
					h("span", { style: titleStyle }, "Antigravity models"),
					h(
						"p",
						{ style: noteStyle },
						"Choose the models Antigravity offers in the model picker. An unchecked model is hidden from the picker but still resolves for a session that already selected it, and it stays on this list so you can enable it again.",
					),
					catalog.status === "loading" ? h("p", { style: noteStyle }, "Reading the models Antigravity reports…") : null,
					catalog.status === "error"
						? h(
								"div",
								{ style: { display: "flex", flexDirection: "column", gap: 6 } },
								h("p", { style: errorStyle, role: "alert" }, `Could not read the model list: ${catalog.error}`),
								h("button", { type: "button", style: buttonStyle, onClick: () => setNonce((value) => value + 1) }, "Retry"),
							)
						: null,
					snapshot !== undefined && snapshot.status !== "ready" ? h("p", { style: noteStyle }, `Waiting for the antigravity-native settings form… (${snapshot.status})`) : null,
					snapshot === undefined ? h("p", { style: noteStyle }, "This client exposes no settings form for antigravity-native.") : null,
					catalog.status === "ready" && snapshot?.status === "ready"
						? h(
								"ul",
								{ style: listStyle, role: "group", "aria-label": "Antigravity models" },
								rows.map((row) =>
									h(
										"li",
										{ key: row.id, style: rowStyle },
										h(
											"label",
											{ style: { display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" } },
											h("input", { type: "checkbox", checked: enabled.has(row.id), disabled: !writable || busy, onChange: () => toggle(row.id) }),
											h("span", null, row.name),
											row.name === row.id ? null : h("span", { style: idStyle }, row.id),
										),
									),
								),
							)
						: null,
					snapshot?.status === "ready"
						? h(
								"div",
								{ style: { display: "flex", alignItems: "center", gap: 8 } },
								h("button", { type: "button", style: buttonStyle, disabled: !writable || busy || !dirty, onClick: save }, busy ? "Saving…" : "Save"),
								h("button", { type: "button", style: buttonStyle, disabled: !writable || busy || saved === null, onClick: resetAll }, "Every model"),
								dirty ? h("span", { style: noteStyle }, "Unsaved changes") : null,
							)
						: null,
					failure ? h("p", { style: errorStyle, role: "alert" }, failure) : null,
					message ? h("p", { style: noteStyle, role: "status" }, message) : null,
				);
			}

			return AntigravityModelsCard;
		}

		module.exports.name = "antigravity-native-client";
		// Services the card reads. cordis guards dotted service ids, so `remote.llm`
		// needs its exact entry or the card throws at render time.
		module.exports.inject = ["slots", "remote", "remote.llm", "configForms"];
		module.exports.MODELS_KEY = MODELS_KEY;
		module.exports.apply = (ctx) => {
			// Settings -> Models: curate which Antigravity models the picker offers.
			const AntigravityModelsCard = mountModelsCard(require, ctx);
			ctx.slots.inject("settings.models.provider-card", () =>
				ctx.slots.register({ name: "settings.models.provider-card", key: MODELS_KEY }, AntigravityModelsCard),
			);
			const AntigravityUsageMeter = mountUsageMeter(require);
			ctx.slots.inject("conversation.composer.dock", () =>
				ctx.slots.register({ name: "conversation.composer.dock", id: USAGE_DOCK_ID, order: 11 }, AntigravityUsageMeter),
			);
		};
		return module.exports;
	},
});
