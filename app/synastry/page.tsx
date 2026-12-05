import type { Metadata } from "next";
import { SynastryWorkbench } from "../components/SynastryWorkbench";

export const metadata: Metadata = {
  title: "公司合盤（候選）",
  description: "把兩家公司的命盤並排，列出彼此之間的主要相位與共同觀察窗口。候選功能，假設逐條列出。",
  robots: { index: false, follow: false },
};

export default function SynastryPage() {
  return <SynastryWorkbench />;
}
