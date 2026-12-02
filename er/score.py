"""Score candidate same-person pairs with Splink (Fellegi-Sunter, unsupervised EM).

Input: records.jsonl, one record per contact card or observed identity:
  {unique_id, first_name, surname, full_name, email, emails[], phone, phones[]}
Output: pairs.csv (unique_id_l, unique_id_r, match_probability) for p >= MIN_P,
        model.json (the trained weights, for explaining any decision).
Code outside this script decides links; this script only scores.
"""

import json
import sys
from pathlib import Path

import duckdb
import splink.comparison_library as cl
from splink import DuckDBAPI, Linker, SettingsCreator, block_on

MIN_P = 0.3


def settings() -> SettingsCreator:
    return SettingsCreator(
        link_type="dedupe_only",
        unique_id_column_name="unique_id",
        # m = P(level | same person): set from domain knowledge, since EM collapses on identifier-heavy data
        # (it decides "same person" means "shares an email"). u = P(level | different people) is learned
        # from this data by random sampling, which is what adapts the weights to the owner's contacts.
        comparisons=[
            cl.ForenameSurnameComparison("first_name", "surname", forename_surname_concat_col_name="full_name")
              .configure(m_probabilities=[0.60, 0.01, 0.12, 0.05, 0.12, 0.08, 0.02]),  # a total name mismatch is rare for one person
            cl.EmailComparison("email").configure(m_probabilities=[0.25, 0.10, 0.05, 0.10, 0.50]),
            cl.ArrayIntersectAtSizes("emails", [1]).configure(m_probabilities=[0.40, 0.60]),
            # Primary phone with term frequencies: a number many records share (an office line) counts for less.
            cl.ExactMatch("phone").configure(term_frequency_adjustments=True, m_probabilities=[0.35, 0.65]),
            # No domain comparison: a shared company domain means "same company", not "same person"
            # (it welded colleagues together in the old system).
        ],
        blocking_rules_to_generate_predictions=[
            block_on("emails", arrays_to_explode=["emails"]),
            block_on("phones", arrays_to_explode=["phones"]),
            block_on("surname", "substr(first_name, 1, 1)"),
            block_on("full_name"),
        ],
        retain_intermediate_calculation_columns=False,
    )


def main(records: str, out_dir: str) -> None:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect()
    # DuckDB 2: consume every result before the connection runs anything else.
    con.execute(f"create table records as select * from read_json_auto('{records}', format='newline_delimited')").fetchall()
    n = con.execute("select count(*) from records").fetchall()[0][0]
    if n < 2:
        (out / "pairs.csv").write_text("unique_id_l,unique_id_r,match_probability\n")
        return
    db = DuckDBAPI(con)
    linker = Linker(db.register("records"), settings(), log_level="WARNING")
    linker.training.estimate_probability_two_random_records_match(
        [block_on("emails", arrays_to_explode=["emails"]), block_on("phones", arrays_to_explode=["phones"])], recall=0.7)
    linker.training.estimate_u_using_random_sampling(max_pairs=2_000_000, seed=1)
    pred = linker.inference.predict(threshold_match_probability=MIN_P)
    con.execute(f"copy (select unique_id_l, unique_id_r, match_probability from {pred.physical_name}) to '{out / 'pairs.csv'}' (header)").fetchall()
    linker.misc.save_model_to_json(str(out / "model.json"), overwrite=True)
    print(json.dumps({"records": n, "pairs": con.execute(f"select count(*) from {pred.physical_name}").fetchall()[0][0]}))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
