import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'fs'
import { basename, join, resolve } from 'path'
import pkg from '../../package.json'

// Templates live in code (not as files) so `create` also works from the compiled binary.
const files = (name: string): Record<string, string> => ({
  'package.json': JSON.stringify({
    name,
    private: true,
    type: 'module',
    scripts: {
      dev:      'bun --watch node_modules/@ajomuch92/onebase/src/cli/index.ts start',
      start:    'onebase start',
      generate: 'onebase generate',
    },
    dependencies:    { [pkg.name]: `^${pkg.version}` },
    devDependencies: { '@types/bun': 'latest' },
  }, null, 2) + '\n',

  'schema/posts.ts': `import { defineCollection, PRESETS } from '@ajomuch92/onebase'

export const posts = defineCollection({
  name: 'posts',
  fields: {
    title:     { type: 'string', required: true },
    body:      { type: 'text' },
    published: { type: 'boolean', default: false },
  },
  // Anyone can read; signed-in users can write. See the README for owner-based rules.
  permissions: PRESETS.PUBLIC_READ,
})
`,

  '.env.example': `# Copy to .env — Bun loads it automatically.
ONEBASE_DB_CLIENT=sqlite
ONEBASE_DB_PATH=./onebase.db

# Leave empty to have OneBase generate one and keep it in the database.
ONEBASE_JWT_SECRET=

# Set both to create the first admin without the interactive prompt.
ONEBASE_ADMIN_EMAIL=
ONEBASE_ADMIN_PASSWORD=
`,

  '.gitignore': `node_modules
*.db
*.db-shm
*.db-wal
.env
uploads
`,

  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'ESNext', module: 'ESNext', moduleResolution: 'bundler',
      allowImportingTsExtensions: true, strict: true, noEmit: true, skipLibCheck: true,
      jsx: 'react-jsx', jsxImportSource: 'hono/jsx', types: ['bun'],
    },
    include: ['schema', 'jobs'],
  }, null, 2) + '\n',
})

export function createProject(target: string | undefined) {
  if (!target) throw new Error('Usage: onebase create <directory>')
  const dir = resolve(target)
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`"${target}" already exists and is not empty`)

  // npm package names: lowercase, no spaces
  const name = basename(dir).toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
  for (const [path, content] of Object.entries(files(name))) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }

  console.log(`✓ Created ${target}

  cd ${target}
  bun install
  bun dev        # → http://localhost:3000/admin
`)
}
