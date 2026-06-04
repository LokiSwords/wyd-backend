Analyze the recent changes in this repository and update the documentation in the wyd-docs repository.

Steps:
1. Run `git log -1 --format="%H %s"` to get the latest commit info
2. Run `git diff HEAD~1 HEAD --name-only` to see which files changed
3. Run `git diff HEAD~1 HEAD` to see the full diff
4. Based on the changes, identify which docs need updating:
   - Changes to `src/routes/` → update `docs/backend/api.md`
   - Changes to `src/db/schema.ts` → update `docs/backend/database.md`
   - Changes to `src/middleware/` → update `docs/backend/middleware.md`
   - New endpoints or breaking changes → update `docs/backend/README.md`
5. Access the local path `../wyd-docs` (or clone `https://github.com/Camarujo133/wyd-docs`)
6. Update the relevant documentation files with clear, concise descriptions of what changed
7. Commit the docs changes with message: `docs(backend): update from commit <hash>`

Focus on documenting:
- REST API endpoints (method, path, request body, response schema)
- Database schema changes (new tables, columns, relations)
- Authentication/authorization requirements
- Environment variables and configuration
