import { mkdir, writeFile, access } from 'fs/promises';
import { join } from 'path';
import { loadConfig } from '../config.js';

export async function newLib(name: string): Promise<void> {
  const config = loadConfig();
  const libDir = join(config.libs_dir, name);

  // Check if lib already exists
  try {
    await access(libDir);
    console.error(`Error: lib '${name}' already exists at ${libDir}`);
    process.exit(1);
  } catch {
    // Lib doesn't exist, good
  }

  // Create directories
  await mkdir(join(libDir, 'src'), { recursive: true });

  // Create package.json
  const packageJson = {
    name: `@structure/${name}`,
    version: '0.0.1',
    private: true,
    type: 'module',
    main: 'src/index.ts',
    scripts: {
      build: 'tsc'
    },
    devDependencies: {
      '@types/node': '^22.0.0',
      typescript: '^5.6.0'
    }
  };
  await writeFile(
    join(libDir, 'package.json'),
    JSON.stringify(packageJson, null, 2) + '\n'
  );

  // Create tsconfig.json
  const tsConfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      declaration: true,
      outDir: 'dist',
      rootDir: 'src'
    },
    include: ['src']
  };
  await writeFile(
    join(libDir, 'tsconfig.json'),
    JSON.stringify(tsConfig, null, 2) + '\n'
  );

  // Create src/index.ts
  await writeFile(
    join(libDir, 'src', 'index.ts'),
    `// ${name} library\nexport {};\n`
  );

  console.log(`Created lib: ${libDir}`);
  console.log(`  - package.json`);
  console.log(`  - tsconfig.json`);
  console.log(`  - src/index.ts`);
}
