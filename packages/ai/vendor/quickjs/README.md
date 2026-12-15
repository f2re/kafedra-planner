# QuickJS для локальных плагинов

В каталоге лежит автономный интерпретатор JavaScript и его обвязка. Node.js загружает их только в одноразовом потоке при проверке или запуске программы. Для установки не нужны npm, компилятор и Интернет. В поставку входит весь каталог `packages`.

Исходные пакеты [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten/tree/v0.32.0) версии 0.32.0 содержат QuickJS [f1139494](https://github.com/bellard/quickjs/commit/f1139494d18a2053630c5ed3384a42bb70db3c53). Файлы `LICENSE` и `emscripten-module.wasm` скопированы без изменений из `@jitl/quickjs-wasmfile-release-sync`. Сборка `engine.mjs` объединяет загрузчик и привязки. У кода плагинов нет функций хоста и загрузчика модулей.

## Воспроизведение в отдельной пустой папке

```bash
npm install --save-exact --ignore-scripts --no-audit --no-fund \
  @jitl/quickjs-wasmfile-release-sync@0.32.0 quickjs-emscripten-core@0.32.0 esbuild@0.27.3
cat > entry.mjs <<'EOF'
import variant from '@jitl/quickjs-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
export const loadQuickJS = () => newQuickJSWASMModuleFromVariant(variant);
EOF
node_modules/.bin/esbuild entry.mjs --bundle --platform=node --format=esm --minify --outfile=engine.mjs
src=node_modules/@jitl/quickjs-wasmfile-release-sync
cp "$src/LICENSE" "$src/dist/emscripten-module.wasm" .
sha256sum LICENSE emscripten-module.wasm engine.mjs
```

Контрольные суммы SHA-256

```text
446a69ae534aa8612d8b16d3bfc670c5a5050597dca3ce9820441a60d5d04fbb  LICENSE
105c3bed22d457e43e3d1c3c1c6959fda62a8fe06f0fc8a985303c3a2be72232  emscripten-module.wasm
5ce68fa08cf7593ebf12847f580d8360ef42b9eb9d5cf9fd1efe4b8c5281a686  engine.mjs
```
