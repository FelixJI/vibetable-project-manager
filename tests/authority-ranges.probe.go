package transactionrules

import (
	"encoding/json"
	"os"
	"testing"
)

// Compiled by go -overlay against the actual pinned engine; never a JS rule emulator.
func TestPMVTReviewRanges(t *testing.T) {
	raw, err := os.ReadFile(os.Getenv("PMVT_AUTHORITY_PROBE"))
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Declaration json.RawMessage `json:"declaration"`
		Images      Images          `json:"images"`
	}
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	declaration, err := Decode(fixture.Declaration)
	if err != nil {
		t.Fatal(err)
	}
	r := Registration{Declaration: declaration}
	clone := func() Images {
		encoded, _ := json.Marshal(fixture.Images)
		var image Images
		if e := json.Unmarshal(encoded, &image); e != nil {
			t.Fatal(e)
		}
		return image
	}
	if err = r.Validate(nil, clone()); err != nil {
		t.Fatalf("valid application plans rejected: %v", err)
	}
	for _, direction := range []string{"delivery", "invoice"} {
		t.Run(direction+" planning authority", func(t *testing.T) {
			series := direction + "_series"
			versions := direction + "_plan_versions"
			logical := direction + "_plan_logical_items"
			items := direction + "_plan_items"
			plan := func() Images {
				images := clone()
				images["materials"] = map[string]map[string]any{"material": {"code": "SYN-A"}}
				images["column_batches"] = map[string]map[string]any{"batch": {"package": "package", "label": "A01"}}
				images["quota_schemes"] = map[string]map[string]any{"scheme": {"code": "SYN-Q", "version": 1, "status": "published", "expected_items": "1"}}
				images["quota_items"] = map[string]map[string]any{"zero": {"scheme": "scheme", "material": "material", "unit_quantity": "0.000", "confirmed": "1"}}
				images["batch_quota_uses"] = map[string]map[string]any{"use": {"batch": "batch", "quota_scheme": "scheme", "seq": 1, "confirmed": "1"}}
				images["obligations"] = map[string]map[string]any{"source": {"source_key": "SYN", "package": "package", "material": "material", "unpriced_currency": "CNY", "quantity": "10.000", "confirmed": "1", "draft_source": nil, "price_version": nil}}
				images["obligation_exceptions"] = map[string]map[string]any{"exception": {"package": "package", "material": "material", "column_batch": "batch", "obligation": nil, "unit_quantity": "10.000", "confirmed": "1"}}
				images[series] = map[string]map[string]any{"series": {"package": "package", "code": "SYN-PLAN", "current_version": "version"}}
				images[versions] = map[string]map[string]any{"version": {"series": "series", "version": 1, "expected_items": "2", "confirmed": "1"}}
				images[logical] = map[string]map[string]any{"logical": {"series": "series", "obligation": "source", "column_batch": "batch", "quota_use": nil, "quota_item": nil, "exception": "exception", "confirmed": "1"}}
				images[items] = map[string]map[string]any{
					"jan": {"plan_version": "version", "logical_item": "logical", "share": 1, "quantity": "6.000", "obligation": "source", "confirmed": "1"},
					"feb": {"plan_version": "version", "logical_item": "logical", "share": 2, "quantity": "4.000", "obligation": "source", "confirmed": "1"},
				}
				return images
			}
			if err := r.Validate(nil, plan()); err != nil {
				t.Fatalf("valid split: %v", err)
			}
			assigned := plan()
			assigned["obligation_exceptions"]["exception"]["obligation"] = "source"
			if err := r.Validate(nil, assigned); err != nil {
				t.Fatalf("valid assigned exception: %v", err)
			}
			for name, change := range map[string]func(Images){
				"signed offset":      func(x Images) { x[items]["jan"]["quantity"], x[items]["feb"]["quantity"] = "11.000", "-1.000" },
				"zero plan item":     func(x Images) { x[items]["jan"]["quantity"] = "0.000" },
				"negative quota":     func(x Images) { x["quota_items"]["zero"]["unit_quantity"] = "-0.001" },
				"negative exception": func(x Images) { x["obligation_exceptions"]["exception"]["unit_quantity"] = "-0.001" },
				"two sources": func(x Images) {
					x[logical]["logical"]["quota_use"], x[logical]["logical"]["quota_item"] = "use", "zero"
				},
				"exception for other obligation": func(x Images) {
					x["obligations"]["other"] = map[string]any{"source_key": "SYN-B", "package": "package", "material": "material", "unpriced_currency": "CNY", "quantity": "10.000", "confirmed": "1", "draft_source": nil, "price_version": nil}
					x["obligation_exceptions"]["exception"]["obligation"] = "other"
				},
				"empty current version": func(x Images) { x[series]["series"]["current_version"] = nil },
				"duplicate exception":   func(x Images) { x["obligation_exceptions"]["second"] = x["obligation_exceptions"]["exception"] },
				"exception from another batch": func(x Images) {
					x["column_batches"]["other"] = map[string]any{"package": "package", "label": "A03"}
					x[logical]["logical"]["column_batch"] = "other"
				},
				"exception from another material": func(x Images) {
					x["materials"]["other"] = map[string]any{"code": "SYN-B"}
					x["obligation_exceptions"]["exception"]["material"] = "other"
				},
			} {
				t.Run(name, func(t *testing.T) {
					images := plan()
					change(images)
					if err := r.Validate(nil, images); err == nil {
						t.Fatal("invalid planning facts accepted by the pinned engine")
					}
				})
			}
		})
	}
	t.Run("saved draft kind can change in either direction", func(t *testing.T) {
		draft := func(kind string) Images {
			image := clone()
			image["terms_drafts"] = map[string]map[string]any{
				"saved": {"package": "package", "kind": kind},
			}
			return image
		}
		if err := r.Validate(draft("standard"), draft("special")); err != nil {
			t.Fatal(err)
		}
		if err := r.Validate(draft("special"), draft("standard")); err != nil {
			t.Fatal(err)
		}
		if err := r.Validate(draft("standard"), draft("invalid")); err == nil {
			t.Fatal("unrecognized draft kind accepted")
		}
	})
	cases := []struct {
		name, entity, id, field string
		value                   any
	}{
		{"negative price", "price_versions", "price", "price_coefficient", "-1"},
		{"negative standard basis", "standard_terms", "normal", "base_amount", "-0.01"},
		{"negative special basis", "special_stages", "special_0", "base_amount", "-0.01"},
		{"standard basis above limit", "standard_terms", "normal", "base_amount", "10000000000000.01"},
		{"special basis above limit", "special_stages", "special_0", "base_amount", "10000000000000.01"},
		{"price coefficient overflow", "price_versions", "price", "price_coefficient", "1000000000000"},
		{"zero ordinal", "price_versions", "price", "version", float64(0)},
		{"negative ordinal", "price_versions", "price", "version", float64(-1)},
		{"unsafe ordinal", "price_versions", "price", "version", float64(9007199254740992)},
		{"tampered price zero", "price_versions", "price", "minimum", "-1"},
		{"tampered cap", "standard_terms", "normal", "base_maximum", "99999999999999.99"},
		{"tampered stage unit", "standard_stages", "normal_0", "unit_count", "2"},
		{"tampered header count", "standard_terms", "normal", "expected_stages", "4"},
		{"tampered ordinary total", "standard_terms", "normal", "total_ratio", "101.00"},
		{"null price", "price_versions", "price", "price_coefficient", nil},
		{"invalid scale", "price_versions", "price", "price_scale", "5"},
		{"null standard basis", "standard_terms", "normal", "base_amount", nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			i := clone()
			i[c.entity][c.id][c.field] = c.value
			if e := r.Validate(nil, i); e == nil {
				t.Fatal("invalid new row accepted")
			} else {
				t.Log(e)
			}
		})
	}
	t.Run("negative ratio still rejected without redundant upper rule", func(t *testing.T) {
		i := clone()
		i["standard_stages"]["normal_0"]["ratio"] = "-1.00"
		i["standard_stages"]["normal_1"]["ratio"] = "101.00"
		if e := r.Validate(nil, i); e == nil {
			t.Fatal("negative ratio accepted")
		}
	})
	t.Run("four stages cannot replace five", func(t *testing.T) {
		i := clone()
		delete(i["standard_stages"], "normal_4")
		i["standard_stages"]["normal_0"]["ratio"] = "100.00"
		if e := r.Validate(nil, i); e == nil {
			t.Fatal("four stages accepted")
		}
	})
	t.Run("frozen warranty cannot change", func(t *testing.T) {
		i := clone()
		i["standard_terms"]["normal"]["warranty_duration_value"] = "24"
		if e := r.Validate(clone(), i); e == nil {
			t.Fatal("old warranty changed")
		}
	})
	t.Run("event correction is separate from agreement", func(t *testing.T) {
		i := clone()
		i["packages"]["package"]["acceptance_date"] = "2026-02-01"
		if e := r.Validate(clone(), i); e != nil {
			t.Fatal(e)
		}
	})
	t.Run("zero and exact cap remain legal", func(t *testing.T) {
		i := clone()
		i["price_versions"]["price"]["price_coefficient"] = "0"
		i["standard_terms"]["normal"]["base_amount"] = "0.00"
		i["special_stages"]["special_0"]["base_amount"] = "10000000000000.00"
		if e := r.Validate(nil, i); e != nil {
			t.Fatal(e)
		}
	})
	t.Run("negative zero is noncanonical at the complete authority boundary", func(t *testing.T) {
		for _, c := range []struct{ entity, id, field, value string }{
			{"price_versions", "price", "price_coefficient", "-0"},
			{"standard_terms", "normal", "base_amount", "-0.00"},
		} {
			for _, format := range declaration.Decimals {
				if format.Entity == c.entity && format.Field == c.field {
					n, parseErr := format.Parse(c.value)
					if parseErr != nil || n.Sign() != 0 {
						t.Fatalf("parser observation changed: %v", parseErr)
					}
				}
			}
			i := clone()
			i[c.entity][c.id][c.field] = c.value
			if e := r.Validate(nil, i); e == nil || e.Error() != "transaction.decimal_noncanonical" {
				t.Fatalf("complete authority must reject noncanonical zero: %v", e)
			}
		}
	})
}
