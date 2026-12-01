import { useState, type FormEvent } from "react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { login } from "@/lib/api"

export function LoginPage({ onDone, embedded = false }: { onDone: () => void; embedded?: boolean }) {
  const [username, setUsername] = useState("admin")
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError("")
    try {
      await login(username, password)
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={
        embedded
          ? "grid min-h-[65svh] place-items-center p-4"
          : "grid min-h-svh place-items-center bg-[radial-gradient(ellipse_at_top,var(--accent),transparent_60%)] p-4"
      }
    >
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="text-xl">连接 Freqtrade 机器人后端</CardTitle>
          <CardDescription>
            使用项目根目录 <code className="rounded bg-muted px-1">.env</code> 中配置的账号登录（需先启动{" "}
            <code className="rounded bg-muted px-1">docker compose up -d</code>）。未启动 Docker 时可直接返回使用内置本地模拟引擎。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="username">用户名</FieldLabel>
                <Input id="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
              </Field>
              <Field data-invalid={!!error || undefined}>
                <FieldLabel htmlFor="password">密码</FieldLabel>
                <Input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-invalid={!!error || undefined}
                  required
                />
                {error && <FieldError>{error}</FieldError>}
              </Field>
              <div className="flex flex-col gap-2">
                <Button type="submit" disabled={busy}>
                  {busy && <Spinner data-icon="inline-start" />}
                  登录 Freqtrade
                </Button>
                <Button type="button" variant="outline" nativeButton={false} render={<a href="#/bots" />}>
                  返回本地模拟机器人控制台
                </Button>
              </div>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
