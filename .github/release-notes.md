## Download

| Your Mac | File |
|---|---|
| Apple Silicon (M1, M2, M3, M4…) | `TextLayer-…-arm64.dmg` |
| Intel | `TextLayer-…-x64.dmg` |

Not sure? Apple menu → **About This Mac**. If it says "Chip: Apple M…", pick **arm64**.

## First launch

TextLayer isn't notarized by Apple, so macOS warns you the first time:

1. Open the `.dmg` and drag **TextLayer** into **Applications**.
2. Open TextLayer. macOS says it can't verify the developer. Click **Done**.
3. Go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.

If macOS says the app is "damaged", run this in Terminal, then open it again:

```
xattr -cr /Applications/TextLayer.app
```

See the [README](https://github.com/whatnowning/textlayer#readme) for how to use it.
