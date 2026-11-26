# Demo

`evd demo` shows a whole failure without reading your machine. It fills a separate store with made-up data: three
snapshots, a passing and a failing `npm test`, a good tag, and one recorded failure.

## Run it

The examples use `./.envidence` so every command points at the same files. Leave out `--store` to use your normal
store folder instead. The demo always writes to a `demo` folder inside it and leaves the rest alone.

```sh
evd demo --reset --store ./.envidence
```

The story in the data:

| What           | Value                                                            |
| -------------- | ---------------------------------------------------------------- |
| Failure        | `npm test` exits with code 1                                     |
| Case           | `CASE-20261023-7F3A`                                             |
| Strongest lead | global npm package `typescript` changed, 72/100, high confidence |
| Second lead    | user PATH order changed, 38/100, low confidence                  |
| Hidden         | free disk space changed, which counts as background              |

Both changes happened after the passing run and before the failing one, so they are listed under "before it ran".
Nothing changed while the command ran.

## Look around

For these commands `--store` points straight at the demo folder:

```sh
evd why --store ./.envidence/demo
evd log --cases --store ./.envidence/demo
evd show CASE-20261023-7F3A --store ./.envidence/demo
evd restore --case CASE-20261023-7F3A --store ./.envidence/demo
```

`evd restore` without `--apply` only prints the plan. Do not apply the demo plan: it describes the made-up
machine, not yours.

## Report

```sh
evd demo --report --store ./.envidence --out ./.envidence/demo-report.html
```

## Dashboard

```sh
evd demo --ui --no-open --store ./.envidence
```

It prints a link like `http://127.0.0.1:4317/#token=...` and runs until you press Ctrl+C. To open the existing
demo store without setting it up again:

```sh
evd ui --store ./.envidence/demo
```

## Remove it

`evd demo --reset` deletes and recreates only the `demo` folder. To remove it for good, delete that folder and the
report file:

```powershell
Remove-Item -Recurse -Force ./.envidence/demo
```

```sh
rm -rf ./.envidence/demo
```
