import io
p = "server.js"
s = io.open(p, encoding="utf-8").read()
old = """        'Content-Type': 'font/ttf',
        'Content-Length': data.length,
        'Cache-Control': 'public, max-age=86400',"""
old = old.replace("        ", "\t\t")
if old not in s:
    old = old.replace("\t\t", "        ")
new = old + "\n" + old.split("\n")[0].rstrip() .replace("'Content-Type': 'font/ttf',", "'Access-Control-Allow-Origin': '*',") 
assert old in s, "font headers not found"
s = s.replace(old, new, 1)
io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("cors added")
