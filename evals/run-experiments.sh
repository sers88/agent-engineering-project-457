#!/bin/sh
# Sequential experiment driver: one model, one attempt at a time.
# Configurations alternate by repeat, so complete pairs appear as early as possible.
set -u
git config --global --add safe.directory '*'
CASES=search-base,cart-saved,order-coupon,search-insufficient,search-budget
CONFIGS="baseline exp1-generic-instructions exp2-root-cause-prefix"
OUT=runs/suites
for r in 0 1 2; do
  for c in $CONFIGS; do
    if [ ! -f "$OUT/$c/r$r/result.json" ]; then
      node src/eval-cli.ts suite --split dev --cases "$CASES" --repeats 1 --repeat-from "$r" \
        --config "evals/configs/$c.json" --out "$OUT/$c/r$r" >> "$OUT/$c.log" 2>&1
    fi
  done
done
for c in $CONFIGS; do
  node src/eval-cli.ts merge --name "$c" --parts "$OUT/$c/r0/result.json,$OUT/$c/r1/result.json,$OUT/$c/r2/result.json" \
    --out "$OUT/$c/result.json" >> "$OUT/$c.log" 2>&1
done
# Remaining dev cases: baseline characterisation, one repeat each.
if [ ! -f "$OUT/baseline-extra/result.json" ]; then
  node src/eval-cli.ts suite --split dev --cases search-repeat,search-regression,search-neighbor,source-unavailable \
    --repeats 1 --config evals/configs/baseline.json --out "$OUT/baseline-extra" >> "$OUT/baseline-extra.log" 2>&1
fi
echo done > "$OUT/DONE"
