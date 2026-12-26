// Select an actual business zone where the synthetic practice has not opened yet.
// Admission uses the live booking clock as well as the existing evaluation fixture.
const hour = new Date().getUTCHours();
export const [zone, offset] =
  hour >= 18
    ? ["Asia/Dhaka", "+06:00"]
    : hour >= 11
      ? ["Pacific/Pago_Pago", "-11:00"]
      : hour >= 7
        ? ["America/Puerto_Rico", "-04:00"]
        : hour >= 5
          ? ["Atlantic/Cape_Verde", "-01:00"]
          : ["Africa/Johannesburg", "+02:00"];
