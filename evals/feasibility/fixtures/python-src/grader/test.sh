cd "$APP" && PYTHONPATH="$APP/src" python3 -m unittest discover -s "$TESTS" -p 'grader_*.py'
