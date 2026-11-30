// File: modules/mdl_item/src/shared/ItemProjection.ts
import { ProjectionHandler } from "../../../../packages/core_unv/src/cqrs/types";
import { LedgerEventDoc } from "../../../../packages/core_unv/src/ledger/schema";

export interface UomConversionItem {
  id: string;
  value: number; // Nilai kapasitas, misal: 25
  uom: string; // Satuan standar, misal: "KG"
  label?: string; // Label display, misal: "25 KG"
  isDefault?: boolean;
}

export interface ItemState {
  categories: any[];
  uoms: any[];
  products: any[];
}

export class ItemProjection implements ProjectionHandler<ItemState> {
  aggregateType = "ITEM_DOMAIN";
  listenTo = [
    "ITEM_CATEGORY",
    "ITEM_UOM",
    "ITEM_PRODUCT",
    "RECEIVING_DOCUMENT",
  ];

  private categories = new Map<string, any>();
  private uoms = new Map<string, any>();
  private products = new Map<string, any>();

  public applyEvent(event: LedgerEventDoc): void {
    const { type, payload, aggregateId } = event;
    switch (type) {
      case "CATEGORY_CREATED":
      case "CATEGORY_UPDATED":
        this.categories.set(aggregateId, {
          id: aggregateId,
          ...payload,
          status: "Aktif",
          isActive: true,
        });
        break;
      case "UOM_CREATED":
      case "UOM_UPDATED":
        this.uoms.set(aggregateId, {
          id: aggregateId,
          ...payload,
          status: "Aktif",
          isActive: true,
        });
        break;
      case "CATEGORY_ARCHIVED":
        if (this.categories.has(aggregateId)) {
          const cat = this.categories.get(aggregateId);
          cat.status = "Arsip";
          cat.isActive = false;
        }
        break;
      case "UOM_ARCHIVED":
        if (this.uoms.has(aggregateId)) {
          const u = this.uoms.get(aggregateId);
          u.status = "Arsip";
          u.isActive = false;
        }
        break;
      case "PRODUCT_CREATED":
        this.products.set(aggregateId, {
          id: aggregateId,
          ...payload,
          aggregateVersion: Number(event.aggregateVersion || 1),
          isExpense: Boolean(payload.isExpense ?? payload.is_expense),
          uomConversions: Array.isArray(payload.uomConversions)
            ? payload.uomConversions
            : Array.isArray(payload.uom_conversions)
              ? payload.uom_conversions
              : [],
          status: "Aktif",
          isActive: true,
        });
        break;
      case "PRODUCT_UPDATED":
        if (this.products.has(aggregateId)) {
          const existing = this.products.get(aggregateId);
          this.products.set(aggregateId, {
            ...existing,
            ...payload,
            aggregateVersion: Number(
              event.aggregateVersion || existing.aggregateVersion || 1,
            ),
            isExpense:
              payload.isExpense !== undefined
                ? Boolean(payload.isExpense)
                : payload.is_expense !== undefined
                  ? Boolean(payload.is_expense)
                  : existing.isExpense,
            uomConversions:
              payload.uomConversions !== undefined
                ? payload.uomConversions
                : payload.uom_conversions !== undefined
                  ? payload.uom_conversions
                  : existing.uomConversions || [],
            approvalStatus: payload.nameChanged
              ? "PENDING"
              : existing.approvalStatus,
            validateId: payload.nameChanged ? null : existing.validateId,
          });
        }
        break;
      case "PRODUCT_VALIDATED":
        if (this.products.has(aggregateId)) {
          const existing = this.products.get(aggregateId);
          this.products.set(aggregateId, {
            ...existing,
            approvalStatus: payload.approvalStatus || "APPROVED",
            validateId: payload.validateId || null,
            aggregateVersion: Number(
              event.aggregateVersion || existing.aggregateVersion || 1,
            ),
          });
        }
        break;
      case "PRODUCT_ARCHIVED":
        if (this.products.has(aggregateId)) {
          const p = this.products.get(aggregateId);
          p.status = "Arsip";
          p.isActive = false;
          if (event.aggregateVersion) {
            p.aggregateVersion = Number(event.aggregateVersion);
          }
        }
        break;
      case "PRODUCT_RESTORED":
        if (this.products.has(aggregateId)) {
          const p = this.products.get(aggregateId);
          p.status = "Aktif";
          p.isActive = true;
          if (event.aggregateVersion) {
            p.aggregateVersion = Number(event.aggregateVersion);
          }
        }
        break;

      // =====================================================================
      // ---> 2. RESPONS DINAMIS HARGA FLUKTUATIF DARI BELANJA RECEIVING <---
      // =====================================================================
      case "RECEIVING_CREATED":
      case "RECEIVING_UPDATED": {
        const p = payload;
        const documentType = String(
          p.reference?.documentType || p.documentType || p.type || "",
        )
          .trim()
          .toUpperCase();
        const supplierId =
          p.reference?.supplierId || p.vendorId || p.supplierId;
        const regionId = p.location?.regionId || p.regionId;
        const outletId = p.location?.outletId || p.outletId;
        const vendorSource = String(
          p.data?.vendorSource || p.reference?.vendorSource || p.vendorSource || "",
        )
          .trim()
          .toUpperCase();

        // FAIL-CLOSED: hanya pembelian vendor eksternal yang boleh mengubah harga.
        // PIUTANG, HUTANG INTERNAL, serta payload yang tidak lengkap harus diabaikan.
        if (documentType !== "HUTANG" || vendorSource !== "EXTERNAL") break;

        // Pertahanan tambahan: outlet tidak boleh dianggap vendor eksternal
        // jika supplier yang dipilih sebenarnya adalah region induknya.
        const isInternal = Boolean(
          supplierId && regionId && supplierId === regionId,
        );

        if (isInternal) break;

        // 3. KUNCI SCOPE LEVEL (Pemisahan Tegas Region vs Outlet)
        const scopeKey = outletId ? outletId : regionId ? regionId : "DEFAULT";
        const items = p.data?.items || p.items || [];

        items.forEach((item: any) => {
          if (item.isExpense) return;

          const product = this.products.get(item.itemId);
          if (product) {
            const currentPricing = product.pricing || {};
            const scopePricing = currentPricing[scopeKey] ||
              currentPricing["DEFAULT"] || {
                basePrice: 0,
                marginPercentage: 0,
                sellingPrice: 0,
              };

            const newBasePrice = Math.round(Number(item.price) || 0);
            const margin = Number(scopePricing.marginPercentage) || 0;
            const newSellingPrice =
              margin > 0
                ? Math.round(newBasePrice + newBasePrice * (margin / 100))
                : scopePricing.sellingPrice &&
                    scopePricing.sellingPrice > newBasePrice
                  ? scopePricing.sellingPrice
                  : newBasePrice;

            // 4. Injeksi Harga TEPAT SASARAN
            currentPricing[scopeKey] = {
              basePrice: newBasePrice,
              marginPercentage: margin,
              sellingPrice: newSellingPrice,
            };

            if (!currentPricing["DEFAULT"]) {
              currentPricing["DEFAULT"] = currentPricing[scopeKey];
            }

            product.pricing = { ...currentPricing };
            this.products.set(item.itemId, { ...product });
          }
        });
        break;
      }

      // Biarkan COMPLETED numpang lewat tanpa memodifikasi produk
      case "RECEIVING_COMPLETED": {
        break;
      }
    }
  }

  public getState(): ItemState {
    return {
      categories: Array.from(this.categories.values()),
      uoms: Array.from(this.uoms.values()),
      products: Array.from(this.products.values()),
    };
  }

  public reset(): void {
    this.categories.clear();
    this.uoms.clear();
    this.products.clear();
  }

  /**
   * Menerima Snapshot Fisik langsung dari tabel PostgreSQL server (Zero-Replay)
   */
  public restoreState(state: ItemState): void {
    this.categories.clear();
    this.uoms.clear();
    this.products.clear();

    if (state) {
      state.categories?.forEach((c: any) => {
        const isAct =
          c.isActive !== undefined
            ? Boolean(c.isActive)
            : c.is_active !== undefined
              ? Boolean(c.is_active)
              : c.status !== "Arsip";
        this.categories.set(c.id, {
          ...c,
          status: isAct ? "Aktif" : "Arsip",
          isActive: isAct,
        });
      });

      state.uoms?.forEach((u: any) => {
        const isAct =
          u.isActive !== undefined
            ? Boolean(u.isActive)
            : u.is_active !== undefined
              ? Boolean(u.is_active)
              : u.status !== "Arsip";
        this.uoms.set(u.id, {
          ...u,
          status: isAct ? "Aktif" : "Arsip",
          isActive: isAct,
        });
      });

      state.products?.forEach((p: any) => {
        const isAct =
          p.isActive !== undefined
            ? Boolean(p.isActive)
            : p.is_active !== undefined
              ? Boolean(p.is_active)
              : p.status !== "Arsip";

        // Normalisasi versi agregat dari DB PostgreSQL
        const normVersion = Number(
          p.aggregateVersion ?? p.aggregate_version ?? 1,
        );

        // Parsing defensif untuk objek pricing
        let parsedPricing = p.pricing;
        if (typeof parsedPricing === "string") {
          try {
            parsedPricing = JSON.parse(parsedPricing);
          } catch {
            parsedPricing = {};
          }
        }

        this.products.set(p.id, {
          ...p,
          status: isAct ? "Aktif" : "Arsip",
          isActive: isAct,
          isExpense: Boolean(p.isExpense ?? p.is_expense),
          pricing: parsedPricing || {},
          aggregateVersion: normVersion,
          uomConversions: Array.isArray(p.uomConversions)
            ? p.uomConversions
            : Array.isArray(p.uom_conversions)
              ? p.uom_conversions
              : [],
        });
      });
    }
  }
}
