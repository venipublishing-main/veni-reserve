export type Profile = {
  display_name: string;
  timezone: string;
  default_locale: string;
  default_currency: string;
  terminology: { staff_member?: { singular: string; plural: string } };
};
export const defaults: Profile = {
  display_name: "",
  timezone: "Africa/Johannesburg",
  default_locale: "en-ZA",
  default_currency: "ZAR",
  terminology: {},
};
export function ProfileFields({
  profile,
  setProfile,
}: {
  profile: Profile;
  setProfile: (v: Profile) => void;
}) {
  return (
    <>
      {(
        [
          "display_name",
          "timezone",
          "default_locale",
          "default_currency",
        ] as const
      ).map((key) => (
        <label className="block" key={key}>
          {key.replaceAll("_", " ")}
          <input
            required
            maxLength={key === "display_name" ? 120 : 80}
            className="block w-full rounded border p-2"
            value={profile[key]}
            onChange={(e) => setProfile({ ...profile, [key]: e.target.value })}
          />
        </label>
      ))}
      {(["singular", "plural"] as const).map((key) => (
        <label className="block" key={key}>
          Staff term ({key}, optional)
          <input
            className="block w-full rounded border p-2"
            value={profile.terminology.staff_member?.[key] ?? ""}
            onChange={(e) => {
              const pair = {
                singular: "",
                plural: "",
                ...profile.terminology.staff_member,
                [key]: e.target.value,
              };
              setProfile({
                ...profile,
                terminology:
                  pair.singular || pair.plural ? { staff_member: pair } : {},
              });
            }}
          />
        </label>
      ))}
    </>
  );
}
