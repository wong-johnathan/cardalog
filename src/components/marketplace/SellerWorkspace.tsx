"use client";

import { useCallback, useEffect, useId, useState } from "react";
import Link from "next/link";
import { z } from "zod";
import type { Game, Condition } from "../../contracts/common";
import {
  SellerListingSchema, ListingCreateRequestSchema, ListingEditRequestSchema,
  ListingCloseRequestSchema, PhotoPresignRequestSchema, PhotoPresignSchema, PhotoFinalizeResultSchema,
  type SellerListing,
} from "../../contracts/listings";
import { apiGet, apiSend, idempotencyKey } from "../collection/http";
import { CONDITION_LABELS, formatCents } from "../collection/money";
import { parseAskingPrice } from "./marketplace";
import styles from "./marketplace.module.css";

type Stock = { stock_version: number; owned: number; keep: number; offered: number; reserved: number };
const StockSchema = z.object({ stock_version: z.number().int().nonnegative(), owned: z.number().int().nonnegative(), keep: z.number().int().nonnegative(), offered: z.number().int().nonnegative(), reserved: z.number().int().nonnegative() });
const conditions: Condition[] = ["NM", "LP", "MP", "HP", "DAMAGED"];
const errorText = "This action could not be verified. Reload the latest listings and stock before attempting it again.";

export function SellerWorkspace({ game, variantId }: { game?: Game; variantId?: string }) {
  const [listings, setListings] = useState<SellerListing[] | null>(null);
  const [failure, setFailure] = useState(false);
  const [stock, setStock] = useState<Stock | null>(null);
  const [stockFailed, setStockFailed] = useState(false);
  const scope = game ? `?game=${game}` : "";
  const load = useCallback(async () => {
    setFailure(false);
    setStockFailed(false);
    const listingRead = apiGet<unknown>(`/api/listings${scope}`)
      .then(data => setListings(z.array(SellerListingSchema).parse(data)))
      .catch(() => { setListings(null); setFailure(true); });
    const stockRead = variantId ? apiGet<unknown>(`/api/collection/lots?variant_id=${encodeURIComponent(variantId)}${game ? `&game=${game}` : ""}`)
      .then(data => setStock(StockSchema.parse(data)))
      .catch(() => {setStock(null); setStockFailed(true);}) : Promise.resolve();
    await Promise.all([listingRead, stockRead]);
  }, [scope, variantId, game]);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);
  return <>
    <button type="button" className="button" onClick={() => void load()}>Reload listings and stock</button>
    {variantId && <section className="panel" style={{marginBlock:16}}>
      <h2>Create a listing</h2>
      <p><Link href={`/cards/${variantId}`}>Selected card</Link></p>
      {stock ? <CreateListing variantId={variantId} stock={stock} onDone={load}/> : <p role="status">{stockFailed ? "This card or its stock is unavailable for the selected game." : "Checking your stock…"}</p>}
    </section>}
    {!variantId && <p className="support">Choose a card from the catalogue to create a listing. Listings can only use stock you own and have not retained or committed.</p>}
    {failure && <p role="alert" className="notice danger">Could not load your listings.</p>}
    {!failure && !listings && <p role="status">Loading your listings…</p>}
    {listings && (listings.length === 0 ? <p className="panel">You have no listings in this view.</p> : <div className={styles.grid}>{listings.map(listing => <ListingEditor key={listing.listing_id + ":" + listing.version} listing={listing} onDone={load}/>)}</div>)}
  </>;
}

function CreateListing({ variantId, stock, onDone }: { variantId: string; stock: Stock; onDone: () => Promise<void> }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const cents = parseAskingPrice(String(fields.get("price") ?? ""));
    const body = ListingCreateRequestSchema.safeParse({
      variant_id: variantId, condition: fields.get("condition"), quantity:Number(fields.get("quantity")),
      unit_price_cents:cents, location:String(fields.get("location") ?? "") || null, note:String(fields.get("note") ?? "") || null,
      expected_stock_version:stock.stock_version, idempotency_key:idempotencyKey(),
    });
    if (!body.success) { setMessage("Enter a valid condition, positive quantity and USD asking price."); return; }
    setBusy(true); setMessage("");
    try { await apiSend("/api/listings", body.data); await onDone(); form.reset(); setMessage("Listing created."); }
    catch { setMessage(errorText); await onDone(); }
    finally { setBusy(false); }
  }
  return <form onSubmit={submit}>
    <p className="support">Owned {stock.owned} · Keep {stock.keep} · Offered {stock.offered} · Reserved {stock.reserved}. Availability is checked by the server.</p>
    <div className="field"><label htmlFor={id+"condition"}>Condition</label><select id={id+"condition"} name="condition">{conditions.map(condition => <option key={condition} value={condition}>{CONDITION_LABELS[condition]}</option>)}</select></div>
    <div className="field"><label htmlFor={id+"quantity"}>Quantity</label><input id={id+"quantity"} name="quantity" type="number" min="1" max="1000000" defaultValue="1" required/></div>
    <div className="field"><label htmlFor={id+"price"}>Asking price per copy (USD)</label><input id={id+"price"} name="price" inputMode="decimal" placeholder="0.00" required/></div>
    <div className="field"><label htmlFor={id+"location"}>Location (optional)</label><input id={id+"location"} name="location" maxLength={200}/></div>
    <div className="field"><label htmlFor={id+"note"}>Notes (optional)</label><textarea id={id+"note"} name="note" maxLength={2000}/></div>
    <button className="button primary" disabled={busy || stock.owned === 0} type="submit">{busy ? "Creating…" : "Create listing"}</button>
    {message && <p role="status">{message}</p>}
  </form>;
}

function ListingEditor({ listing, onDone }: { listing: SellerListing; onDone: () => Promise<void> }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [edit, setEdit] = useState(false);
  const [closing, setClosing] = useState(false);
  const endpoint = `/api/listings/${listing.listing_id}`;
  async function update(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const body = ListingEditRequestSchema.safeParse({ listing_id:listing.listing_id, quantity:Number(data.get("quantity")), unit_price_cents:parseAskingPrice(String(data.get("price") ?? "")), location:String(data.get("location") ?? "") || null, note:String(data.get("note") ?? "") || null, expected_version:listing.version, idempotency_key:idempotencyKey() });
    if (!body.success) { setMessage("Check the quantity and USD price."); return; }
    setBusy(true);setMessage("");
    try { await apiSend(endpoint, body.data, "PATCH"); setEdit(false); await onDone(); }
    catch { setMessage(errorText); }
    finally {setBusy(false);}
  }
  async function close() {
    setBusy(true); setMessage("");
    try {
      const body = ListingCloseRequestSchema.parse({ listing_id:listing.listing_id, expected_version:listing.version, idempotency_key:idempotencyKey() });
      const response = await fetch(endpoint, {method:"DELETE", headers:{"Content-Type":"application/json", Accept:"application/json"}, body:JSON.stringify(body), credentials:"same-origin"});
      const envelope = await response.json() as {ok?:boolean};
      if (!response.ok || envelope.ok !== true) throw new Error("UNAVAILABLE");
      setClosing(false); await onDone();
    } catch { setMessage(errorText); }
    finally {setBusy(false);}
  }
  return <article className={`panel ${styles.listing}`}>
    <p className="eyebrow">{listing.status}</p>
    <h2><Link href={`/cards/${listing.variant_id}`}>View card</Link></h2>
    <p>{CONDITION_LABELS[listing.condition]} · {listing.quantity} copies · {formatCents(listing.unit_price.amount_cents)} USD / copy</p>
    <p className="support">Owned {listing.owned} · Reserved {listing.reserved} · Offered {listing.offered} · Additional available {listing.available}</p>
    {listing.photos.length > 0 && <div className={styles.photos}>{listing.photos.map(photo => (
      // eslint-disable-next-line @next/next/no-img-element
      <img key={photo.photo_id} src={photo.image_url} alt={photo.label || "Listing photo"} loading="lazy"/>
    ))}</div>}
    {listing.status === "ACTIVE" && <>
      <div className="actions"><button type="button" className="button" disabled={busy} onClick={() => setEdit(!edit)}>Edit</button><button type="button" className="button" disabled={busy} onClick={() => setClosing(!closing)}>Close listing</button></div>
      {edit && <form onSubmit={update}>
        <div className="field"><label htmlFor={id+"quantity"}>Quantity</label><input id={id+"quantity"} type="number" name="quantity" min="1" max="1000000" defaultValue={listing.quantity} required/></div>
        <div className="field"><label htmlFor={id+"price"}>USD asking price</label><input id={id+"price"} name="price" inputMode="decimal" defaultValue={formatCents(listing.unit_price.amount_cents).slice(1)} required/></div>
        <div className="field"><label htmlFor={id+"location"}>Location</label><input id={id+"location"} name="location" maxLength={200} defaultValue={listing.location ?? ""}/></div>
        <div className="field"><label htmlFor={id+"note"}>Notes</label><textarea id={id+"note"} name="note" maxLength={2000} defaultValue={listing.note ?? ""}/></div>
        <button className="button primary" type="submit" disabled={busy}>Save changes</button>
      </form>}
      {closing && <div className="notice warning"><p>Remove this listing from the marketplace?</p><button type="button" disabled={busy} className="button" onClick={() => void close()}>Confirm close</button><button type="button" className="button" onClick={() => setClosing(false)} disabled={busy}>Cancel</button></div>}
      <PhotoUpload listing={listing} onDone={onDone}/>
    </>}
    {message && <p role="alert">{message}</p>}
  </article>;
}

function PhotoUpload({ listing, onDone }: {listing: SellerListing;onDone:()=>Promise<void>}) {
  const id = useId();
  const [busy, setBusy]=useState(false);
  const [message,setMessage]=useState("");
  async function upload(event:React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=event.currentTarget;
    const fields=new FormData(form);
    const file=fields.get("photo");
    if (!(file instanceof File)) return;
    const body=PhotoPresignRequestSchema.safeParse({listing_id:listing.listing_id,content_type:file.type,size_bytes:file.size,label:String(fields.get("label")??""),idempotency_key:idempotencyKey()});
    if(!body.success){setMessage("Choose a JPEG, PNG or WebP image (up to 5 MB).");return;}
    setBusy(true);setMessage("");
    try{
      const presign=PhotoPresignSchema.parse(await apiSend("/api/photos/presign",body.data));
      // Upload exactly the file approved by the server to its signed object URL.
      const sent=await fetch(presign.upload_url,{method:presign.upload_method,headers:{"Content-Type":presign.content_type},body:file,credentials:"omit"});
      if(!sent.ok)throw new Error("UPLOAD_FAILED");
      PhotoFinalizeResultSchema.parse(await apiSend("/api/photos/finalize",{listing_id:listing.listing_id,finalize_token:presign.finalize_token,idempotency_key:idempotencyKey()}));
      form.reset();setMessage("Photo uploaded.");await onDone();
    }catch{setMessage("Upload could not be verified. Reload before trying another upload; an unfinished upload may need reconciliation.");}
    finally{setBusy(false);}
  }
  return <form onSubmit={upload} style={{marginTop:16}}>
    <h3>Listing photo</h3>
    <div className="field"><label htmlFor={id+"photo"}>Photo</label><input id={id+"photo"} name="photo" type="file" accept="image/jpeg,image/png,image/webp" required/></div>
    <div className="field"><label htmlFor={id+"label"}>Photo label</label><input id={id+"label"} name="label" maxLength={200}/></div>
    <button type="submit" className="button" disabled={busy||listing.photos.length>=15}>{busy?"Uploading…":"Upload photo"}</button>
    {message&&<p role="status">{message}</p>}
  </form>;
}
