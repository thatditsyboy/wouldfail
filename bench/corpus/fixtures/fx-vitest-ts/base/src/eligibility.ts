export interface Parcel {
  weightKg: number;
  country: string;
}

export function canShip(p: Parcel): boolean {
  return (
    p.weightKg > 0 &&
    p.weightKg <= 30 &&
    p.country !== "XX"
  );
}
