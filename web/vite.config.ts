import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, loadEnv } from "vite"

// 每个机器人一个代理前缀：/ft/<bot>/api/v1/... → 对应 Freqtrade REST API，省掉 CORS 配置
const BOTS: Record<string, string> = {
  spot: "http://127.0.0.1:8080",
  futures: "http://127.0.0.1:8081",
}

// 本地开发没有 nginx 门禁：代理直接带上 .env 里的 Freqtrade API 账号，前端无需登录
const env = loadEnv("", resolve(import.meta.dirname, ".."), "FREQTRADE__API_SERVER__")
const ftAuth =
  "Basic " +
  Buffer.from(`${env.FREQTRADE__API_SERVER__USERNAME ?? ""}:${env.FREQTRADE__API_SERVER__PASSWORD ?? ""}`).toString("base64")

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    proxy: {
      ...Object.fromEntries(
        Object.entries(BOTS).map(([id, target]) => [
          `/ft/${id}`,
          {
          target,
          changeOrigin: true,
          headers: { Authorization: ftAuth },
          rewrite: (p: string) => p.replace(`/ft/${id}`, ""),
        },
        ])
      ),
      "/bn-spot": {
        target: "https://api.binance.com",
        changeOrigin: true,
        rewrite: (p: string) => p.replace(/^\/bn-spot/, ""),
      },
      "/bn-fapi": {
        target: "https://fapi.binance.com",
        changeOrigin: true,
        rewrite: (p: string) => p.replace(/^\/bn-fapi/, ""),
      },
    },
  },
})
