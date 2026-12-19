# Made-up ledger for layout mockups: fake names, fake amounts, nothing from the real books.
import json, random
random.seed(7)
acc = [
  {"id": "cube", "name": "國泰 CUBE 卡 1234", "kind": "card"},
  {"id": "richart-card", "name": "台新 Richart 卡 5678", "kind": "card"},
  {"id": "richart", "name": "台新 Richart 2468", "kind": "deposit"},
  {"id": "esun", "name": "玉山存款", "kind": "deposit"},
  {"id": "post", "name": "郵局存款", "kind": "deposit"},
  {"id": "sinopac", "name": "永豐存款", "kind": "deposit"},
  {"id": "loan", "name": "學貸", "kind": "loan"},
]
shops = {"cube": ["全家便利商店", "優步", "UBER EATS", "誠品書店", "蝦皮購物", "Apple.com"],
         "richart-card": ["中油", "全聯福利中心", "家樂福", "高鐵"],
         "richart": ["街口支付扣款", "LINE Pay 扣款", "早餐店", "麵店"],
         "esun": ["房租 013"], "post": ["健保費"], "sinopac": ["手機門號"]}
tx = []; bal = []
months = ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]
for m in months:
    last = 18 if m == "2026-12" else 28
    for a, names in shops.items():
        n = {"cube": 14, "richart-card": 6, "richart": 18, "esun": 1, "post": 1, "sinopac": 1}[a]
        if m == "2026-12" and a in ("richart-card", "post", "sinopac"): continue  # those arrive with the statement
        for i in range(n):
            amt = {"esun": 12000, "post": 826, "sinopac": 599}.get(a) or random.choice([65, 120, 180, 240, 320, 450, 880, 1290, 2100])
            tx.append({"account": a, "date": f"{m}-{random.randint(1, last):02d}", "amount": -amt, "description": random.choice(names)})
    tx.append({"account": "post", "date": f"{m}-05", "amount": 20000, "description": "學校 GR-1"})
    tx.append({"account": "post", "date": f"{m}-10", "amount": 6000, "description": "學校 GR-1"})
    if m != "2026-12": tx.append({"account": "esun", "date": f"{m}-15", "amount": 3500, "description": "學校 GR-1"})
    tx.append({"account": "richart", "date": f"{m}-20", "amount": 12, "description": "利息"})
for a, v in [("cube", -15000), ("richart-card", -4200), ("richart", 86000), ("esun", 42000), ("post", 31000), ("sinopac", 9000), ("loan", -120000)]:
    bal.append({"account": a, "date": "2026-12-18", "amount": v})
json.dump({"batch": "fake-1", "accounts": acc, "balances": bal, "transactions": tx}, open("fake.json", "w"), ensure_ascii=False)
print(len(tx))
