import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import { fileURLToPath, URL } from 'node:url'

// The Tailwind config is passed explicitly. PostCSS otherwise resolves it from
// the process CWD, so building from the repository root found no config at all,
// fell back to empty `content`, and emitted a stylesheet with no utilities —
// which looks like a successful build producing an unstyled app.
export default {
  plugins: [
    tailwindcss({ config: fileURLToPath(new URL('./tailwind.config.mjs', import.meta.url)) }),
    autoprefixer(),
  ],
}
