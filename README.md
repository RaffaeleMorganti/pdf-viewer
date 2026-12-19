# PDF Viewer
PDF viewer with flip-book interface integration to allow flipping pages like a book when using "Page Scrolling" mode.

## Info
This is a web viewer written in javascript with no external dependencies. It works with almost every browser.

Try it now [HERE](https://raffaelemorganti.github.io/pdf-viewer/)

## Requirements
This project is based on the distributed version of PDF.js 6.5.438, downloaded [here](https://mozilla.github.io/pdf.js/getting_started/#download).

Since version 2, it also requires to be served from HTTP server due to changes in the PDF.js library.

## Develop
If you want to add features feel free to make a PR.
To help you to understand how it works here a list of modified files in order to accomplish this result:

| Type | Path | Files | Diffs |
| --- | --- | --- | --- |
| HTML | ./pdfjs/web/ | index.html | included links to custom js and css |
| JS | ./pdf-turn/ | page-flip.js | ***NEW*** |
| CSS | ./pdf-turn/ | page-flip.css | ***NEW*** |


## License
This project is released under [MIT License](https://github.com/RaffaeleMorganti/pdf-viewer/blob/master/LICENSE), however code from PDF.js is released under [Apache License](https://github.com/mozilla/pdf.js/blob/master/LICENSE).
