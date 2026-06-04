@echo off
git config core.hooksPath .githooks
echo Hooks configured: git will run .githooks/post-commit after each commit.
