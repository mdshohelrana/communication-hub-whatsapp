using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace UnifiedMessaging.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class PostSocialDetailUrn : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "SocialDetailUrn",
                table: "Posts",
                type: "text",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "SocialDetailUrn",
                table: "Posts");
        }
    }
}
