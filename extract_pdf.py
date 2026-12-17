import pdfplumber
import sys

def extract(path, outpath):
    text_parts = []
    with pdfplumber.open(path) as pdf:
        for i, page in enumerate(pdf.pages):
            t = page.extract_text() or ""
            text_parts.append(f"\n--- PAGE {i+1} ---\n{t}")
            # try tables too
            tables = page.extract_tables()
            for ti, table in enumerate(tables):
                text_parts.append(f"\n[TABLE {ti+1} on page {i+1}]\n")
                for row in table:
                    text_parts.append(" | ".join([c if c else "" for c in row]))
    full = "\n".join(text_parts)
    with open(outpath, "w", encoding="utf-8") as f:
        f.write(full)
    print(f"Wrote {len(full)} chars to {outpath}")

if __name__ == "__main__":
    extract(sys.argv[1], sys.argv[2])
