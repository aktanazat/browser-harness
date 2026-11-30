import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Autocomplete, Button, FormControl, FormControlLabel, FormHelperText, FormLabel, Radio, RadioGroup, TextField } from "@mui/material";

const fields = ["sex", "former", "month", "day", "year", "country", "region"] as const;
type Field = typeof fields[number];
const blank = { sex: "", former: "", month: "", day: "", year: "", country: "", region: "" };
const required = "This question is required.";

function PracticeForm() {
  const [values, setValues] = useState(blank);
  const [attempted, setAttempted] = useState(false);
  const [firstError, setFirstError] = useState<Field>();
  const [review, setReview] = useState("");
  const jump = useRef<HTMLButtonElement>(null);
  const update = (field: Field, value: string) => setValues((old) => ({ ...old, [field]: value }));
  const error = (field: Field) => attempted && !values[field];
  useEffect(() => { if (firstError) jump.current?.focus(); }, [firstError]);

  const radio = (field: "sex" | "former", label: string, options: string[]) => (
    <FormControl component="fieldset" required error={error(field)}>
      <FormLabel component="legend">{label}</FormLabel>
      <RadioGroup name={field} value={values[field]} onChange={(_, value) => update(field, value)}>
        {options.map((choice) => <FormControlLabel key={choice} value={choice} control={<Radio />} label={choice} />)}
      </RadioGroup>
      {error(field) && <FormHelperText role="alert">{required}</FormHelperText>}
    </FormControl>
  );
  const combo = (field: "month" | "country" | "region", label: string, options: string[]) => (
    <Autocomplete id={field} options={options} value={values[field] || null} onChange={(_, choice) => update(field, choice ?? "")}
      filterOptions={(available, { inputValue }) => {
        const query = inputValue.trim().toLowerCase();
        return query ? available.filter((option) => option.toLowerCase().includes(query)) : [];
      }}
      renderInput={(params) => <TextField {...params} label={field === "month" ? undefined : label} placeholder={field === "month" ? label : undefined} required={field !== "month"} error={field !== "month" && error(field)}
        helperText={field !== "month" && error(field) ? required : undefined} slotProps={{ formHelperText: { role: "alert" } }} />} />
  );
  const dateMissing = error("month") || error("day") || error("year");

  return <main>
    <h1>Personal information</h1>
    <form noValidate onSubmit={async (event) => {
      event.preventDefault();
      setAttempted(true);
      const missing = fields.find((field) => !values[field]);
      if (missing) {
        if (!attempted) void fetch(`/usc-validation?missing=${fields.filter((field) => !values[field]).length}`);
        setFirstError(missing);
        return;
      }
      setFirstError(undefined);
      const response = await fetch(`/usc-preview?${new URLSearchParams(values)}`);
      setReview(await response.text());
    }}>
      {firstError && <Button ref={jump} type="button" onClick={() => document.querySelector<HTMLElement>(`[name=${firstError}], #${firstError}`)?.focus()}>Go to first error</Button>}
      {radio("sex", "Legal Sex", ["Female", "Male", "Another response"])}
      {radio("former", "Do you have any materials under a former legal name?", ["Yes", "No"])}
      <FormControl component="fieldset" required error={dateMissing}>
        <FormLabel component="legend">Date of Birth</FormLabel>
        <div className="date">
          {combo("month", "Month", ["April", "May", "June"])}
          <select id="day" value={values.day} onChange={(e) => update("day", e.target.value)}><option value="">Day</option><option>18</option><option>19</option></select>
          <select id="year" value={values.year} onChange={(e) => update("year", e.target.value)}><option value="">Year</option><option>2004</option><option>2005</option></select>
        </div>
        {dateMissing && <FormHelperText role="alert">{required}</FormHelperText>}
      </FormControl>
      {combo("country", "Country", ["Canada", "United States", "United Kingdom"])}
      {combo("region", "State/Province", values.country === "Canada" ? ["Ontario", "Quebec"] : ["California", "Oregon"])}
      <Button type="submit" variant="contained">Save &amp; Continue</Button>
    </form>
    {review && <section><h2>Practice preview</h2><p>{review}</p></section>}
  </main>;
}

createRoot(document.getElementById("root")!).render(<PracticeForm />);
