"use client";

import { APP_BASE_PATH } from "@/lib/app-config";
import type { AnchorKey } from "@/lib/company-chart";
import type { CorrelationResult, CrossAspect, SharedWindow } from "@/lib/synastry";
import Link from "next/link";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import styles from "./synastry.module.css";

type Side = {
  symbol: string;
  name: string;
  region: "TW" | "US";
  exchange: string;
  anchor: {
    key: AnchorKey;
    label: string;
    date: string;
    precisionLabel: string;
    timeLabel: string;
    timeZone: string;
    source: { label: string; url: string; quote?: string };
  };
  prices: { status: "available" | "unavailable"; basis: string; source: string | null; sourceLabel: string | null };
};

type SynastryPayload = {
  candidate: true;
  orbDegrees: number;
  windowDays: number;
  assumptions: string[];
  a: Side;
  b: Side;
  crossAspects: CrossAspect[];
  toneSummary: { focus: number; tension: number; flow: number; total: number };
  sharedWindows: SharedWindow[];
  correlation: CorrelationResult;
};

const TONE_LABEL = { focus: "聚焦", tension: "張力", flow: "順流" } as const;
const SYMBOL_PATTERN = /^(?:\d{4,6}|[A-Z]{1,5}(?:\.[A-Z]{1,2})?)$/;

function normalize(value: string) {
  return value.trim().toUpperCase().replace(/-/g, ".");
}

function SideInput({
  id,
  title,
  symbol,
  anchor,
  onSymbol,
  onAnchor,
}: {
  id: string;
  title: string;
  symbol: string;
  anchor: AnchorKey;
  onSymbol: (value: string) => void;
  onAnchor: (value: AnchorKey) => void;
}) {
  return (
    <fieldset className={styles.side}>
      <legend>{title}</legend>
      <label htmlFor={`${id}-symbol`}>股票代號</label>
      <input
        id={`${id}-symbol`}
        value={symbol}
        onChange={(event) => onSymbol(event.target.value.toUpperCase().replace(/[^0-9A-Z.\-]/g, "").slice(0, 8))}
        autoCapitalize="characters"
        autoComplete="off"
        spellCheck={false}
        placeholder="2330 或 AAPL"
      />
      <label htmlFor={`${id}-anchor`}>命盤基準</label>
      <select id={`${id}-anchor`} value={anchor} onChange={(event) => onAnchor(event.target.value as AnchorKey)}>
        <option value="listing">首次公開交易</option>
        <option value="established">成立／創立日</option>
      </select>
    </fieldset>
  );
}

export function SynastryWorkbench() {
  const [aSymbol, setASymbol] = useState("2330");
  const [bSymbol, setBSymbol] = useState("2454");
  const [aAnchor, setAAnchor] = useState<AnchorKey>("listing");
  const [bAnchor, setBAnchor] = useState<AnchorKey>("listing");
  const [payload, setPayload] = useState<SynastryPayload | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (a: string, aKey: AnchorKey, b: string, bKey: AnchorKey) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ a, aAnchor: aKey, b, bAnchor: bKey });
      const response = await fetch(`${APP_BASE_PATH}/api/synastry?${params.toString()}`, { signal: controller.signal });
      const data = await response.json().catch(() => null) as SynastryPayload | { error?: string } | null;
      if (!response.ok || !data || !("crossAspects" in data)) {
        throw new Error((data && "error" in data && data.error) || "資料暫時無法取得");
      }
      setPayload(data);
      window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") return;
      setPayload(null);
      setError(caught instanceof Error ? caught.message : "資料暫時無法取得");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const a = normalize(params.get("a") || "2330");
    const b = normalize(params.get("b") || "2454");
    const aKey = params.get("aAnchor") === "established" ? "established" : "listing";
    const bKey = params.get("bAnchor") === "established" ? "established" : "listing";
    const start = window.setTimeout(() => {
      setASymbol(a);
      setBSymbol(b);
      setAAnchor(aKey);
      setBAnchor(bKey);
      void load(a, aKey, b, bKey);
    }, 0);
    return () => {
      window.clearTimeout(start);
      abortRef.current?.abort();
    };
  }, [load]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const a = normalize(aSymbol);
    const b = normalize(bSymbol);
    if (!SYMBOL_PATTERN.test(a) || !SYMBOL_PATTERN.test(b)) {
      setError("兩個代號都要是 4 至 6 碼臺股代號，或美股英文代號。");
      return;
    }
    void load(a, aAnchor, b, bAnchor);
  };

  return (
    <main className={styles.page}>
      <header className={styles.masthead}>
        <Link className={styles.brand} href="/"><b>盤勢</b><small>PANSHI</small></Link>
        <span className={styles.candidateTag}>候選功能・未定案</span>
      </header>

      <section className={styles.intro}>
        <h1>公司合盤</h1>
        <p>
          把兩家公司的命盤並排，列出彼此之間的主要相位，以及接下來同一顆行運星先後觸到兩張盤的日子。
          這是候選版本：沒有既有規格，下面的假設都可以推翻。
        </p>
      </section>

      <form className={styles.form} onSubmit={submit}>
        <SideInput id="a" title="第一家公司" symbol={aSymbol} anchor={aAnchor} onSymbol={setASymbol} onAnchor={setAAnchor} />
        <SideInput id="b" title="第二家公司" symbol={bSymbol} anchor={bAnchor} onSymbol={setBSymbol} onAnchor={setBAnchor} />
        <button type="submit" disabled={loading}>{loading ? "整理中" : "比對兩張盤"}</button>
      </form>

      <div aria-live="polite">
        {error ? <p className={styles.error} role="alert">{error}</p> : null}
      </div>

      {payload ? (
        <>
          <section className={styles.pair} aria-label="兩張命盤的基準">
            {[payload.a, payload.b].map((side) => (
              <article key={side.symbol}>
                <span>{side.exchange} · {side.symbol}</span>
                <h2>{side.name}</h2>
                <p>{side.anchor.label} {side.anchor.date}</p>
                <small>{side.anchor.precisionLabel}・{side.anchor.timeLabel}・{side.anchor.timeZone}</small>
                <a href={side.anchor.source.url} target="_blank" rel="noreferrer">{side.anchor.source.label} ↗</a>
              </article>
            ))}
          </section>

          <section className={styles.block} aria-labelledby="cross-title">
            <h3 id="cross-title">兩張盤之間的主要相位</h3>
            <p className={styles.summary}>
              容許度 {payload.orbDegrees}° 內共 {payload.toneSummary.total} 組：
              聚焦 {payload.toneSummary.focus}・張力 {payload.toneSummary.tension}・順流 {payload.toneSummary.flow}。
              只列件數，不換算成相合分數。
            </p>
            <table className={styles.table}>
              <thead>
                <tr><th>{payload.a.name}</th><th>相位</th><th>{payload.b.name}</th><th>容許度</th><th>性質</th></tr>
              </thead>
              <tbody>
                {payload.crossAspects.map((aspect) => (
                  <tr key={`${aspect.aBody}-${aspect.aspect}-${aspect.bBody}`}>
                    <td>{aspect.aGlyph} {aspect.aBodyZh}</td>
                    <td>{aspect.aspectGlyph} {aspect.aspectZh}</td>
                    <td>{aspect.bGlyph} {aspect.bBodyZh}</td>
                    <td>{aspect.orb.toFixed(2)}°</td>
                    <td>{TONE_LABEL[aspect.tone]}</td>
                  </tr>
                ))}
                {!payload.crossAspects.length ? (
                  <tr><td colSpan={5}>容許度內沒有主要相位。</td></tr>
                ) : null}
              </tbody>
            </table>
          </section>

          <section className={styles.block} aria-labelledby="window-title">
            <h3 id="window-title">共同觀察窗口（未來 {payload.windowDays} 天）</h3>
            {payload.sharedWindows.length ? (
              <ul className={styles.windows}>
                {payload.sharedWindows.map((window) => (
                  <li key={`${window.a.id}-${window.b.id}`}>
                    <b>{window.transitGlyph} 行運{window.transitBodyZh}</b>
                    <span>{payload.a.name}：{window.a.date} {window.a.aspectZh}{window.a.natalBodyZh}</span>
                    <span>{payload.b.name}：{window.b.date} {window.b.aspectZh}{window.b.natalBodyZh}</span>
                    <small>相隔 {window.gapDays} 天</small>
                  </li>
                ))}
              </ul>
            ) : (
              <p>未來 {payload.windowDays} 天內，沒有同一顆行運星在 3 天內先後觸到兩張盤。</p>
            )}
          </section>

          <section className={styles.block} aria-labelledby="evidence-title">
            <h3 id="evidence-title">驗證鏡：日報酬同步程度</h3>
            {payload.correlation.status === "ok" ? (
              <p>
                {payload.correlation.from} 至 {payload.correlation.to} 共 {payload.correlation.sessions} 個共同交易日，
                日報酬相關係數 {payload.correlation.coefficient.toFixed(2)}。
                這只描述過去同步的程度，不代表因果，也不代表未來。
              </p>
            ) : (
              <p>{payload.correlation.reason}</p>
            )}
            <ul className={styles.priceSources}>
              {[payload.a, payload.b].map((side) => (
                <li key={side.symbol}>
                  {side.name}：{side.prices.status === "available" ? side.prices.basis : "行情未接入"}
                  {side.prices.source ? (
                    <>
                      {" · "}
                      <a href={side.prices.source} target="_blank" rel="noreferrer">{side.prices.sourceLabel ?? "行情來源"} ↗</a>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>

          <section className={styles.assumptions} aria-labelledby="assumption-title">
            <h3 id="assumption-title">這個候選版本的假設</h3>
            <ol>
              {payload.assumptions.map((item) => <li key={item}>{item}</li>)}
            </ol>
          </section>
        </>
      ) : null}

      <footer className={styles.footer}>
        命盤與價格之間的重合不代表因果，也不能預測未來。本頁不構成投資、法律或財務建議。
      </footer>
    </main>
  );
}
