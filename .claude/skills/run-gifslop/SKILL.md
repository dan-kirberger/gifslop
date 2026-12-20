---
name: run-gifslop
description: Start, restart or rebuild the gifslop dev server (:8000) and web UI, find its logs, and check it's serving the latest build. Use before testing changes in the real app or when the user says the app is down / showing an old version.
---

# Run gifslop locally

The dev server (`server/dev.sh`) serves the API and the built UI (`web/dist`) on **:8000**.
Users on the tailnet hit it directly (e.g. `http://<pc-name>:8000`), so restarts are visible
to them. Python changes need a restart; UI changes only need a rebuild (open pages get a
"Reload" banner because `/api/status` reports a new `webBuild`).

## Rebuild the UI

```sh
cd web && npm run typecheck && npx vite build
```

## (Re)start the server

Background shells of an agent session get killed after a while, so start it **detached**.

Windows (PowerShell):

```powershell
Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
Start-Process -FilePath "C:\Program Files\Git\bin\bash.exe" -WindowStyle Hidden `
  -ArgumentList '-c "cd /c/path/to/gifslop/server && ./dev.sh > ../data/server.log 2>&1"'
```

(Quote the whole `-c` string: `Start-Process` doesn't quote arguments for you. Use Git's
bash, not `C:\Windows\System32\bash.exe`, which is WSL.)

Linux/macOS: `cd server && nohup ./dev.sh > ../data/server.log 2>&1 &`

## Check it

```sh
curl -s localhost:8000/api/status      # mediaRootOk, gpu.ok, webBuild (= index.html mtime)
curl -s localhost:8000/api/me          # who the server thinks the caller is
tail -f data/server.log                # uvicorn access log + errors
```

The search index builds in the background at startup (~5 s for ~13k files on a network drive).

## GPU worker

Lives in its own repo, [workhorse](https://github.com/dan-kirberger/workhorse) (Docker on the GPU PC, port 8770). Health:
`curl localhost:8770/health`. `dev.sh` picks up the token from `../workhorse/.env` if that
checkout sits next to this one.
