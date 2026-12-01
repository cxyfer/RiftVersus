# archival acceptance 的 synthetic fixture

`pnpm acceptance:archival`（不帶參數）使用的輸入（P1 計畫任務 8a、R-DATA-43）。形狀與真實 gen-4 checkpoint 的轉換結果相同，
但 UUID、名稱、raw source 與圖片全部是虛構值，不含任何私有資料。**這裡的通過結果不是真實 gen-4 的 archival 證據。**

| 路徑 | 內容 |
| --- | --- |
| `canonical-rows.json` | canonical 的 21 張表，PG 欄位形狀，依 R-DATA-42 正規化；每個主體都自帶 public ID |
| `objects/` | raw source 與審閱媒體的位元組及 `metadata.json` |
| `reviewed-snapshot.json` | `schemaVersion: 2` 的 reviewed snapshot，archival 與 current snapshot acceptance 共用 |
| `fixture.json` | 核准的 endpoint、raw object 上限與各檔 sha256 |

## 產生方式

不要手改本目錄。修改 `scripts/build-archival-fixture.mjs` 後在 repo 根目錄執行，整個目錄（含本檔）會重新產生：

```sh
pnpm build && node scripts/build-archival-fixture.mjs
```

## sha256

| 檔案 | sha256 |
| --- | --- |
| `canonical-rows.json` | `5a9cf9599740a1ef06b63b17e8617d7689cde305a91ef3597af9b460a1a6d5bb` |
| `fixture.json` | `4566b6c15b574ba478947de4fd8bb84970f5002c470165e9e1987146ef7f4fcb` |
| `objects/media/01f4222180c807a46e603de7599f81bf49b9fcdb6ba9f13ff20d7482d71f69d6.png/body` | `01f4222180c807a46e603de7599f81bf49b9fcdb6ba9f13ff20d7482d71f69d6` |
| `objects/media/01f4222180c807a46e603de7599f81bf49b9fcdb6ba9f13ff20d7482d71f69d6.png/metadata.json` | `3307df9fe5d7eaa22c412d223fb6784e3747365ff8385ffff50fb8e603d559e7` |
| `objects/media/3bda158d7a5d4e8b7dc88b62811d85d9b8f63efae24beea9fb010f037f438ca2.png/body` | `3bda158d7a5d4e8b7dc88b62811d85d9b8f63efae24beea9fb010f037f438ca2` |
| `objects/media/3bda158d7a5d4e8b7dc88b62811d85d9b8f63efae24beea9fb010f037f438ca2.png/metadata.json` | `88114f7740334db708538d719db45c2e5a44cd8aa11d4b791aead07e37c418f5` |
| `objects/media/d6b5b08b65cb1a138e7ab376cf8d21cdd3b3a4de6db1521b4f1e1dc895d96496.png/body` | `d6b5b08b65cb1a138e7ab376cf8d21cdd3b3a4de6db1521b4f1e1dc895d96496` |
| `objects/media/d6b5b08b65cb1a138e7ab376cf8d21cdd3b3a4de6db1521b4f1e1dc895d96496.png/metadata.json` | `33ea679865579d422c6b536ab56214ad9eb8d86c994d29b5d1b4e5998581e93d` |
| `objects/sources/leaguepedia/d751915b620bc7743d3340ca7d6f4229435419b782cd360b6070b7ffb37f5db6/body` | `d751915b620bc7743d3340ca7d6f4229435419b782cd360b6070b7ffb37f5db6` |
| `objects/sources/leaguepedia/d751915b620bc7743d3340ca7d6f4229435419b782cd360b6070b7ffb37f5db6/metadata.json` | `064d34d090954e32becdbc2ad1562335f23be4282cd258d8c91c8626f1c7417b` |
| `objects/sources/leaguepedia/ef8ce6752a9f1de52038938070fe59c59116af4309d986a95e44c8f0e3febdf3/body` | `ef8ce6752a9f1de52038938070fe59c59116af4309d986a95e44c8f0e3febdf3` |
| `objects/sources/leaguepedia/ef8ce6752a9f1de52038938070fe59c59116af4309d986a95e44c8f0e3febdf3/metadata.json` | `a3561157681556fa1e3cf9f0b30db6e9687add23c43b4330132c3f99c5e2e647` |
| `reviewed-snapshot.json` | `76d8460ca56454f0a70394a28873a7eebaa530cf585d87ff1b721a06ce9b157f` |
