# Contributing to Cognita

Thanks for your interest in contributing to Cognita! This document provides guidelines and instructions for contributing.

## Development Setup

### Prerequisites

- Node.js 18+
- npm 9+

### Getting Started

1. Fork the repository
2. Clone your fork:

```bash
git clone https://github.com/julienvanbeveren/cognita.git
cd cognita
```

3. Install dependencies:

```bash
npm install
```

4. Build the project:

```bash
npm run build
```

5. Run type checking:

```bash
npm run typecheck
```

## Making Changes

### Branch Naming

- `feat/<description>` — new features
- `fix/<description>` — bug fixes
- `docs/<description>` — documentation changes
- `refactor/<description>` — code refactoring
- `chore/<description>` — maintenance tasks

### Commit Messages

We follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add new browser action for scrolling
fix: handle timeout in element detection
docs: update configuration examples
refactor: simplify cache key generation
```

### Adding a Changeset

We use [Changesets](https://github.com/changesets/changesets) for versioning and changelogs. Before submitting a PR, add a changeset:

```bash
npx changeset
```

This will prompt you to:
1. Select the type of change (`patch`, `minor`, or `major`)
2. Write a summary of the change

The changeset file will be committed with your PR and used to generate the changelog on release.

**When to use each version bump:**

- `patch` — Bug fixes, documentation updates, internal refactors
- `minor` — New features, new configuration options
- `major` — Breaking changes to the public API or config format

## Code Style

- TypeScript strict mode is enforced
- Use descriptive variable and function names
- Add JSDoc comments for public APIs
- Keep functions focused and small

## Project Structure

```
src/
├── index.ts            # Public API exports
├── types.ts            # TypeScript type definitions
├── cli.ts              # CLI entry point
├── agent.ts            # AI agent that interacts with the browser
├── suite.ts            # Jest test suite integration
├── explore.ts          # App exploration and site mapping
├── generate.ts         # Test file generation
├── model.ts            # AI model configuration
├── cache.ts            # Run caching for replay optimization
└── unique-selector.ts  # CSS selector generation for browser
```

## Pull Request Process

1. Create a branch from `main`
2. Make your changes
3. Add a changeset (`npx changeset`)
4. Ensure `npm run typecheck` passes
5. Ensure `npm run build` succeeds
6. Open a PR against `main`
7. Fill in the PR template with a description of your changes

### PR Checklist

- [ ] Code compiles without errors (`npm run typecheck`)
- [ ] Build succeeds (`npm run build`)
- [ ] Changeset added (if applicable)
- [ ] Documentation updated (if applicable)

## Reporting Issues

When reporting issues, please include:

- Your Node.js version (`node -v`)
- Your OS and version
- Steps to reproduce the issue
- Expected vs actual behavior
- Any relevant error messages or logs

## License

By contributing to Cognita, you agree that your contributions will be licensed under the [Elastic License 2.0 (ELv2)](LICENSE).
