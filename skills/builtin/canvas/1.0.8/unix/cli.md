# Canvas Image Tool Checks (macOS / Linux)

Check whether ImageMagick (`magick`) is available before falling back to Pillow in `./agent`:

```bash
command -v magick
```
