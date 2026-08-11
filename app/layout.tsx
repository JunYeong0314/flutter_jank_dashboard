import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Flutter JANK Local Observatory",
  description: "실행 중인 Flutter 앱의 느린 프레임을 UI와 Raster 원인으로 분리해 분석하는 로컬 대시보드",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ko" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
